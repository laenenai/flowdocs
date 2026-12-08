package auth

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

func TestWaitForProviderRetries(t *testing.T) {
	attempts := 0
	want := &fakeProvider{}
	newProvider := func(context.Context) (Provider, error) {
		attempts++
		if attempts < 3 {
			return nil, errors.New("dex is still booting")
		}
		return want, nil
	}

	got, err := WaitForProvider(context.Background(), time.Second, time.Millisecond, newProvider)
	if err != nil {
		t.Fatalf("WaitForProvider error = %v, want nil", err)
	}
	if got != want {
		t.Error("WaitForProvider returned a different provider than the constructor")
	}
	if attempts != 3 {
		t.Errorf("constructor called %d times, want 3", attempts)
	}
}

func TestWaitForProviderTimesOut(t *testing.T) {
	sentinel := errors.New("connection refused")
	attempts := 0
	newProvider := func(context.Context) (Provider, error) {
		attempts++
		return nil, sentinel
	}

	start := time.Now()
	got, err := WaitForProvider(context.Background(), 15*time.Millisecond, time.Millisecond, newProvider)
	if err == nil {
		t.Fatal("WaitForProvider error = nil, want the last constructor error")
	}
	if !errors.Is(err, sentinel) {
		t.Errorf("error = %v, want the sentinel from the last attempt", err)
	}
	if got != nil {
		t.Error("WaitForProvider returned a provider alongside the timeout error")
	}
	if attempts < 1 {
		t.Error("the constructor was never called: a timeout must still allow one attempt")
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Errorf("WaitForProvider took %v, want a return within the 15ms timeout", elapsed)
	}
}

func TestWaitForProviderStopsOnContextCancel(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(2 * time.Millisecond)
		cancel()
	}()

	start := time.Now()
	_, err := WaitForProvider(ctx, time.Minute, time.Millisecond, func(context.Context) (Provider, error) {
		return nil, errors.New("dex is still booting")
	})
	if !errors.Is(err, context.Canceled) {
		t.Errorf("error = %v, want context.Canceled", err)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Errorf("WaitForProvider took %v after cancellation, want a prompt return", elapsed)
	}
}

func TestWaitForProviderReturnsParentCancellationEvenOnSuccess(t *testing.T) {
	// A caller that already walked away must get its cancellation back,
	// even though the constructor would have succeeded: nothing is built
	// for a caller that is gone.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	attempts := 0
	got, err := WaitForProvider(ctx, time.Minute, time.Millisecond, func(context.Context) (Provider, error) {
		attempts++
		return &fakeProvider{}, nil
	})
	if !errors.Is(err, context.Canceled) {
		t.Errorf("error = %v, want context.Canceled from the parent", err)
	}
	if got != nil {
		t.Error("WaitForProvider returned a provider although the parent was cancelled")
	}
	if attempts != 0 {
		t.Errorf("constructor called %d times, want 0: the parent was already cancelled", attempts)
	}
}

func TestWaitForProviderReportsParentDeadlineAsItsOwn(t *testing.T) {
	// A parent deadline must surface as the parent's error, not be
	// mistaken for this function's own timeout (which would answer with
	// the last constructor error and hide who gave up).
	sentinel := errors.New("dex is unreachable")
	parent, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()

	_, err := WaitForProvider(parent, time.Minute, time.Millisecond, func(context.Context) (Provider, error) {
		return nil, sentinel
	})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("error = %v, want context.DeadlineExceeded from the parent", err)
	}
	if errors.Is(err, sentinel) {
		t.Error("the constructor error masked the parent's deadline")
	}
}

func TestWaitForProviderNonPositiveTimeoutAttemptsOnce(t *testing.T) {
	// A non-positive timeout still performs exactly one attempt: the
	// answer is that attempt's error, never a retry and never a bare
	// deadline without an attempt.
	attempts := 0
	_, err := WaitForProvider(context.Background(), 0, time.Millisecond, func(context.Context) (Provider, error) {
		attempts++
		return nil, errors.New("dex is still booting")
	})
	if attempts != 1 {
		t.Errorf("constructor called %d times, want exactly one attempt", attempts)
	}
	if err == nil {
		t.Error("WaitForProvider error = nil, want the single attempt's error")
	}
}

// serveJSON writes a JSON response for the fake issuer.
func serveJSON(w http.ResponseWriter, payload any) {
	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(payload); err != nil {
		http.Error(w, "test issuer could not encode its response", http.StatusInternalServerError)
	}
}

// signIDToken builds an Ed25519-signed JWT the way Dex issues ID tokens,
// with the test key's kid in the header.
func signIDToken(key ed25519.PrivateKey, kid string, claims jwt.MapClaims) (string, error) {
	token := jwt.NewWithClaims(jwt.SigningMethodEdDSA, claims)
	token.Header["kid"] = kid
	return token.SignedString(key)
}

// withClaim copies claims with one entry replaced, so the rejected-token
// cases start from the accepted token and change exactly one thing.
func withClaim(claims jwt.MapClaims, key string, value any) jwt.MapClaims {
	copied := make(jwt.MapClaims, len(claims)+1)
	maps.Copy(copied, claims)
	copied[key] = value
	return copied
}

// TestOIDCProviderDiscoversAndVerifiesIDTokens runs the production
// OIDCProvider against a fake issuer: a real httptest discovery document,
// a real JWKS with a generated Ed25519 key, and a real token endpoint
// whose ID tokens are signed with that key. NewOIDCProvider must discover
// the issuer, AuthCodeURL must carry state, nonce, and the S256 PKCE
// challenge, Exchange must send the PKCE verifier to the token endpoint,
// and VerifyIDToken must accept a properly signed token — and reject
// wrong-nonce, wrong-audience, and expired tokens. No test skips the
// verifier to the Dex e2e: the signature path is covered right here.
func TestOIDCProviderDiscoversAndVerifiesIDTokens(t *testing.T) {
	const (
		clientID = "flowdoc-web"
		kid      = "test-signing-key"
		state    = "test-state"
		nonce    = "test-nonce"
		// The RFC 7636 appendix B verifier, so the challenge is a pinned
		// vector rather than a value computed by the code under test.
		verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
		subject  = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
	)

	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate ed25519 key error = %v, want nil", err)
	}

	// idTokenClaims are the claims the fake issuer signs: exactly what a
	// Dex ID token for the demo user carries.
	idTokenClaims := func(issuer string) jwt.MapClaims {
		now := time.Now()
		return jwt.MapClaims{
			"iss":   issuer,
			"sub":   subject,
			"aud":   clientID,
			"exp":   now.Add(time.Hour).Unix(),
			"iat":   now.Add(-time.Minute).Unix(),
			"nbf":   now.Add(-time.Minute).Unix(),
			"nonce": nonce,
			"name":  "Ada Lovelace",
			"email": "demo@flowdoc.local",
		}
	}

	var server *httptest.Server
	var tokenForms []url.Values
	mux := http.NewServeMux()
	mux.HandleFunc("/keys", func(w http.ResponseWriter, _ *http.Request) {
		// One Ed25519 key, exactly as Dex publishes it: an OKP JWK with
		// the raw public key base64url-encoded in "x".
		serveJSON(w, map[string]any{
			"keys": []map[string]string{{
				"kty": "OKP",
				"crv": "Ed25519",
				"x":   base64.RawURLEncoding.EncodeToString(public),
				"use": "sig",
				"alg": "EdDSA",
				"kid": kid,
			}},
		})
	})
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			http.Error(w, "test issuer could not parse the token request", http.StatusBadRequest)
			return
		}
		tokenForms = append(tokenForms, r.PostForm)
		signed, err := signIDToken(private, kid, idTokenClaims(server.URL))
		if err != nil {
			http.Error(w, "test issuer could not sign its id token", http.StatusInternalServerError)
			return
		}
		serveJSON(w, map[string]any{
			"access_token":  "fake-access-token",
			"token_type":    "bearer",
			"refresh_token": "fake-refresh-token",
			"expires_in":    3600,
			"id_token":      signed,
		})
	})
	mux.HandleFunc("/.well-known/openid-configuration", func(w http.ResponseWriter, _ *http.Request) {
		// The algorithms must be advertised, or go-oidc falls back to
		// RS256-only and refuses the EdDSA signature.
		serveJSON(w, map[string]any{
			"issuer":                                server.URL,
			"authorization_endpoint":                server.URL + "/auth",
			"token_endpoint":                        server.URL + "/token",
			"jwks_uri":                              server.URL + "/keys",
			"id_token_signing_alg_values_supported": []string{"EdDSA"},
		})
	})
	server = httptest.NewServer(mux)
	defer server.Close()

	ctx := context.Background()
	provider, err := NewOIDCProvider(ctx, server.URL, clientID, "", server.URL+"/callback", []string{"openid", "profile", "email", "offline_access"})
	if err != nil {
		t.Fatalf("NewOIDCProvider error = %v, want nil: the test issuer is discoverable", err)
	}

	// The authorization URL carries everything one login needs: the
	// state, the nonce, the S256 challenge for the verifier, the client,
	// the redirect, and the scopes.
	parsed, err := url.Parse(provider.AuthCodeURL(state, nonce, verifier))
	if err != nil {
		t.Fatalf("AuthCodeURL is not a URL: %v", err)
	}
	query := parsed.Query()
	for name, want := range map[string]string{
		"state":                 state,
		"nonce":                 nonce,
		"code_challenge":        CodeChallenge(verifier),
		"code_challenge_method": "S256",
		"client_id":             clientID,
		"redirect_uri":          server.URL + "/callback",
		"response_type":         "code",
		"scope":                 "openid profile email offline_access",
	} {
		if got := query.Get(name); got != want {
			t.Errorf("AuthCodeURL %s = %q, want %q", name, got, want)
		}
	}

	// The exchange reaches the token endpoint with the code and the PKCE
	// verifier, and returns the whole token set.
	tokens, err := provider.Exchange(ctx, "fake-code", verifier)
	if err != nil {
		t.Fatalf("Exchange error = %v, want nil", err)
	}
	if len(tokenForms) != 1 {
		t.Fatalf("the token endpoint saw %d requests, want 1", len(tokenForms))
	}
	form := tokenForms[0]
	if got := form.Get("code"); got != "fake-code" {
		t.Errorf("token request code = %q, want the authorization code", got)
	}
	if got := form.Get("code_verifier"); got != verifier {
		t.Error("the token request did not carry the PKCE code_verifier")
	}
	if got := form.Get("redirect_uri"); got != server.URL+"/callback" {
		t.Errorf("token request redirect_uri = %q, want the configured redirect", got)
	}
	if tokens.AccessToken != "fake-access-token" {
		t.Errorf("TokenSet.AccessToken = %q, want the access token from the endpoint", tokens.AccessToken)
	}
	if tokens.RefreshToken != "fake-refresh-token" {
		t.Errorf("TokenSet.RefreshToken = %q, want the refresh token from the endpoint", tokens.RefreshToken)
	}
	if tokens.IDToken == "" {
		t.Error("TokenSet.IDToken is empty, want the id_token from the endpoint")
	}
	if !tokens.Expiry.After(time.Now()) || !tokens.Expiry.Before(time.Now().Add(time.Hour+time.Minute)) {
		t.Errorf("TokenSet.Expiry = %v, want about an hour out (expires_in 3600)", tokens.Expiry)
	}

	// A token signed by the issuer, for this client and this nonce, is
	// accepted and mapped to the identity it carries.
	identity, err := provider.VerifyIDToken(ctx, tokens.IDToken, nonce)
	if err != nil {
		t.Fatalf("VerifyIDToken error = %v, want nil for the issuer's own token", err)
	}
	wantIdentity := Identity{Subject: subject, Name: "Ada Lovelace", Email: "demo@flowdoc.local"}
	if *identity != wantIdentity {
		t.Errorf("VerifyIDToken identity = %+v, want %+v", *identity, wantIdentity)
	}

	// A valid signature is not enough. The nonce binds the token to this
	// browser's login, so a token minted for another login is refused.
	otherNonce, err := signIDToken(private, kid, withClaim(idTokenClaims(server.URL), "nonce", "another-login"))
	if err != nil {
		t.Fatalf("sign id token error = %v, want nil", err)
	}
	if _, err := provider.VerifyIDToken(ctx, otherNonce, nonce); err == nil {
		t.Error("VerifyIDToken accepted a token whose nonce belongs to another login")
	}
	// A token for another client must not vouch for this one.
	otherAudience, err := signIDToken(private, kid, withClaim(idTokenClaims(server.URL), "aud", "some-other-app"))
	if err != nil {
		t.Fatalf("sign id token error = %v, want nil", err)
	}
	if _, err := provider.VerifyIDToken(ctx, otherAudience, nonce); err == nil {
		t.Error("VerifyIDToken accepted a token for another audience")
	}
	// A token without a usable subject names nobody: OIDC requires sub,
	// and a session minted from an empty one could never be signed for
	// downstream. The claim omitted entirely...
	omittedSub := idTokenClaims(server.URL)
	delete(omittedSub, "sub")
	subless, err := signIDToken(private, kid, omittedSub)
	if err != nil {
		t.Fatalf("sign id token error = %v, want nil", err)
	}
	if _, err := provider.VerifyIDToken(ctx, subless, nonce); err == nil {
		t.Error("VerifyIDToken accepted a token whose sub claim is omitted")
	}
	// ...and the claim present but empty or whitespace.
	for name, sub := range map[string]string{
		"empty subject":                  "",
		"whitespace subject":             "   ",
		"JavaScript-whitespace-only sub": "\uFEFF",
	} {
		t.Run(name, func(t *testing.T) {
			signed, err := signIDToken(private, kid, withClaim(idTokenClaims(server.URL), "sub", sub))
			if err != nil {
				t.Fatalf("sign id token error = %v, want nil", err)
			}
			if _, err := provider.VerifyIDToken(ctx, signed, nonce); err == nil {
				t.Errorf("VerifyIDToken accepted a token with %s", name)
			}
		})
	}
	// U+0085 is not JavaScript whitespace: it must survive verification
	// rather than being rejected by Go's broader strings.TrimSpace.
	nextLineSubject, err := signIDToken(private, kid, withClaim(idTokenClaims(server.URL), "sub", "\u0085"))
	if err != nil {
		t.Fatalf("sign id token error = %v, want nil", err)
	}
	nextLineIdentity, err := provider.VerifyIDToken(ctx, nextLineSubject, nonce)
	if err != nil {
		t.Fatalf("VerifyIDToken rejected U+0085 subject: %v", err)
	}
	if nextLineIdentity.Subject != "\u0085" {
		t.Errorf("VerifyIDToken subject = %q, want U+0085", nextLineIdentity.Subject)
	}
	// An expired token is refused, signature or not.
	expired, err := signIDToken(private, kid, withClaim(idTokenClaims(server.URL), "exp", time.Now().Add(-2*time.Hour).Unix()))
	if err != nil {
		t.Fatalf("sign id token error = %v, want nil", err)
	}
	if _, err := provider.VerifyIDToken(ctx, expired, nonce); err == nil {
		t.Error("VerifyIDToken accepted an expired token")
	}
	// A token signed by a key the issuer never published is refused: the
	// signature really is checked against the JWKS.
	_, stranger, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate second ed25519 key error = %v, want nil", err)
	}
	forged, err := signIDToken(stranger, kid, idTokenClaims(server.URL))
	if err != nil {
		t.Fatalf("sign id token error = %v, want nil", err)
	}
	if _, err := provider.VerifyIDToken(ctx, forged, nonce); err == nil {
		t.Error("VerifyIDToken accepted a token signed by a key the issuer never published")
	}
	// And garbage never reaches the claim checks.
	if _, err := provider.VerifyIDToken(ctx, "not-a-jwt", nonce); err == nil {
		t.Error("VerifyIDToken accepted a string that is not a token at all")
	}
}
