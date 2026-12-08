package auth

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/token"
	"golang.org/x/oauth2"
)

// Provider is the OIDC machinery the login flow needs: building the
// authorization URL for one login, exchanging the authorization code, and
// verifying the ID token that comes back. The narrow interface lets the
// handler tests run against a fake with no network, and keeps the BFF
// testable against any compliant issuer, Dex included.
type Provider interface {
	// AuthCodeURL returns the authorization endpoint URL the browser is
	// sent to, carrying state, nonce, and the S256 PKCE challenge for
	// codeVerifier.
	AuthCodeURL(state, nonce, codeVerifier string) string
	// Exchange trades the authorization code, proven with the PKCE
	// verifier, for the token set.
	Exchange(ctx context.Context, code, codeVerifier string) (*TokenSet, error)
	// VerifyIDToken checks the raw ID token's signature, issuer, and
	// audience, that its nonce claim matches expectedNonce, and that it
	// carries a usable subject, then returns the identity it vouches
	// for.
	VerifyIDToken(ctx context.Context, rawIDToken, expectedNonce string) (*Identity, error)
}

// TokenSet is what the token endpoint returns for one authorization code.
// The Dex tokens never reach the browser: the handlers copy them straight
// into the server-side session.
type TokenSet struct {
	IDToken      string
	AccessToken  string
	RefreshToken string
	Expiry       time.Time
}

// Identity is the user the ID token vouches for: the subject (Dex's user
// ID), and the profile claims the display name and email are derived from.
type Identity struct {
	Subject string
	Name    string
	Email   string
}

// OIDCProvider is the production Provider: a discovered issuer, an oauth2
// client for the code exchange, and an ID-token verifier pinned to the
// client. One instance serves every request; it holds no per-login state.
type OIDCProvider struct {
	verifier *oidc.IDTokenVerifier
	oauth2   oauth2.Config
}

// Compile-time proof that the production provider satisfies the interface
// the handlers depend on.
var _ Provider = (*OIDCProvider)(nil)

// NewOIDCProvider discovers the issuer (one GET to
// issuer/.well-known/openid-configuration) and returns a provider pinned
// to clientID and redirectURL. Discovery is the only fallible step, and
// the one WaitForProvider retries while the stack boots.
func NewOIDCProvider(ctx context.Context, issuer, clientID, clientSecret, redirectURL string, scopes []string) (*OIDCProvider, error) {
	discovered, err := oidc.NewProvider(ctx, issuer)
	if err != nil {
		return nil, fmt.Errorf("oidc: discover issuer %s: %w", issuer, err)
	}
	return &OIDCProvider{
		// The verifier checks signature (via the issuer's JWKS), issuer,
		// audience, and expiry; the nonce is checked per login against
		// the transaction that started it.
		verifier: discovered.Verifier(&oidc.Config{ClientID: clientID}),
		oauth2: oauth2.Config{
			ClientID:     clientID,
			ClientSecret: clientSecret,
			Endpoint:     discovered.Endpoint(),
			RedirectURL:  redirectURL,
			Scopes:       scopes,
		},
	}, nil
}

// AuthCodeURL returns the URL the browser is redirected to: the oauth2
// authorization URL plus this login's state, nonce, and S256 PKCE
// challenge. The verifier itself never leaves the server.
func (p *OIDCProvider) AuthCodeURL(state, nonce, codeVerifier string) string {
	return p.oauth2.AuthCodeURL(state,
		oidc.Nonce(nonce),
		oauth2.SetAuthURLParam("code_challenge", CodeChallenge(codeVerifier)),
		oauth2.SetAuthURLParam("code_challenge_method", "S256"),
	)
}

// Exchange trades the authorization code for the token set, proving the
// code belongs to this login with the PKCE verifier. An ID token must be
// present — the BFF builds the session identity from it — so a token
// response without one fails here rather than later.
func (p *OIDCProvider) Exchange(ctx context.Context, code, codeVerifier string) (*TokenSet, error) {
	oauthToken, err := p.oauth2.Exchange(ctx, code,
		oauth2.SetAuthURLParam("code_verifier", codeVerifier),
	)
	if err != nil {
		return nil, fmt.Errorf("oidc: exchange authorization code: %w", err)
	}
	rawIDToken, ok := oauthToken.Extra("id_token").(string)
	if !ok || rawIDToken == "" {
		return nil, errors.New("oidc: token response carries no id_token")
	}
	return &TokenSet{
		IDToken:      rawIDToken,
		AccessToken:  oauthToken.AccessToken,
		RefreshToken: oauthToken.RefreshToken,
		Expiry:       oauthToken.Expiry,
	}, nil
}

// VerifyIDToken verifies the raw ID token — signature against the issuer's
// JWKS, then issuer, audience, and expiry — and requires the nonce claim
// to match the one stored in the login transaction, which is what binds
// the token to this browser's login and blocks a token minted for another
// session. It also requires a usable subject: OIDC mandates sub, and a
// token without one names nobody the session could be for. On success it
// returns the identity the token vouches for.
func (p *OIDCProvider) VerifyIDToken(ctx context.Context, rawIDToken, expectedNonce string) (*Identity, error) {
	idToken, err := p.verifier.Verify(ctx, rawIDToken)
	if err != nil {
		return nil, fmt.Errorf("oidc: verify id token: %w", err)
	}
	// The library deliberately does not check the nonce; the expected one
	// always comes from a login transaction, so a missing or mismatched
	// claim means the token was not minted for this login.
	if idToken.Nonce == "" || idToken.Nonce != expectedNonce {
		return nil, errors.New("oidc: id token nonce does not match the login transaction")
	}
	// An empty or whitespace-only subject cannot become the session's
	// identity ID: the session would be authenticated yet unusable,
	// because no downstream FlowDoc token can be signed for an empty ID.
	// Rejecting it here keeps the breakage at the login that caused it.
	if token.TrimJavaScript(idToken.Subject) == "" {
		return nil, errors.New("oidc: id token carries no usable subject")
	}
	var claims struct {
		Name  string `json:"name"`
		Email string `json:"email"`
	}
	if err := idToken.Claims(&claims); err != nil {
		return nil, fmt.Errorf("oidc: decode id token claims: %w", err)
	}
	return &Identity{
		Subject: idToken.Subject,
		Name:    claims.Name,
		Email:   claims.Email,
	}, nil
}

// WaitForProvider retries provider construction until it succeeds, the
// timeout passes, or the caller's context ends. Dex and the BFF start
// together in the dev stack, and discovery can reach the issuer a moment
// before it listens, so the BFF retries instead of refusing to boot.
//
// The caller's context is kept apart from this function's own timeout:
// the constructor gets a context bounded by both, but a caller that
// cancelled — or whose deadline arrived — gets its own error back, even
// when the constructor had just succeeded, because nothing should be
// built for a caller that is gone. When this function's own timeout
// fires with the caller still waiting, the last constructor error is
// returned — "context deadline exceeded" would hide why discovery kept
// failing — and context.DeadlineExceeded only when no attempt produced
// an error. The first attempt happens immediately, even for a
// non-positive timeout; interval spaces out the rest, and once the
// deadline has fired no further attempt is made.
func WaitForProvider(ctx context.Context, timeout, interval time.Duration, newProvider func(context.Context) (Provider, error)) (Provider, error) {
	if interval <= 0 {
		interval = time.Second
	}
	// parent is the caller's context, watched separately so its
	// cancellation or deadline can never be answered as if it were this
	// function's own timeout; attemptCtx is what the constructor gets,
	// bounded by both.
	parent := ctx
	attemptCtx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()

	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	var lastErr error
	// endWait answers what to return when the wait must end without a
	// provider: the caller's error if its context ended, otherwise the
	// last constructor error — or the bare deadline when nothing failed.
	endWait := func() (Provider, error) {
		if err := parent.Err(); err != nil {
			return nil, err
		}
		if lastErr != nil {
			return nil, lastErr
		}
		return nil, context.DeadlineExceeded
	}

	// The first attempt is unconditional; attempted marks every later
	// iteration, which must not start once the deadline has fired.
	attempted := false
	for {
		// The caller's context is checked before every attempt: no work
		// is started for a caller that is already gone.
		if err := parent.Err(); err != nil {
			return nil, err
		}
		if attempted && attemptCtx.Err() != nil {
			return endWait()
		}
		provider, err := newProvider(attemptCtx)
		attempted = true
		// ...and after every attempt, so a success that raced with the
		// caller walking away is still discarded.
		if err := parent.Err(); err != nil {
			return nil, err
		}
		if err == nil {
			if provider != nil {
				return provider, nil
			}
			// A constructor that "succeeds" without a provider is a bug
			// in the constructor; treat it as a failed attempt rather
			// than answering the caller with (nil, nil).
			err = errors.New("oidc: provider constructor returned no provider")
		}
		lastErr = err

		select {
		case <-attemptCtx.Done():
			// attemptCtx also ends with the parent, so let endWait tell
			// the two apart: the caller's error wins; only a live caller
			// means the wait's own timeout fired.
			return endWait()
		case <-ticker.C:
		}
	}
}
