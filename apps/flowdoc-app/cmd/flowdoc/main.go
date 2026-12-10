// Command flowdoc runs the flowdoc Go BFF server: the login and
// session endpoints in front of Dex, the JWKS the collaboration
// server verifies tokens against, the authenticated proxy to the
// FlowDoc API, and the SPA — all on one listener.
package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/appdb"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/auth"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/config"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/flowdoc"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/httpserver"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/proxy"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/session"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/token"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/webassets"
)

// shutdownTimeout bounds how long in-flight requests may take to
// finish after a shutdown signal arrives.
const shutdownTimeout = 10 * time.Second

// providerWaitTimeout and providerWaitInterval bound the OIDC
// discovery retry: Dex and the BFF start together in the stack, and
// discovery can race Dex's listener, so the BFF retries once a second
// for half a minute instead of refusing to boot.
const (
	providerWaitTimeout  = 30 * time.Second
	providerWaitInterval = time.Second
)

func main() {
	if err := run(); err != nil {
		slog.Error("flowdoc exited with an error", "error", err)
		os.Exit(1)
	}
}

func run() error {
	cfg, err := config.Load()
	if err != nil {
		return fmt.Errorf("load config: %w", err)
	}

	// The signal context is created before anything that waits, so a
	// shutdown signal during startup (the Dex retry included) ends the
	// boot instead of hanging it.
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// The BFF owns a separate app database for people, membership, and
	// commands. The development stack opts into forward-only migrations;
	// production starts against an already migrated database by default.
	if cfg.AppAutoMigrate {
		if err := appdb.Migrate(ctx, cfg.AppDatabaseURL); err != nil {
			return fmt.Errorf("migrate app database: %w", err)
		}
	}
	pool, err := appdb.Open(ctx, cfg.AppDatabaseURL, int32(cfg.AppDBMaxConns))
	if err != nil {
		return fmt.Errorf("open app database: %w", err)
	}
	defer pool.Close()
	appStore := appdb.NewStore(pool)

	// The signing key: a configured file, or — only when ephemeral
	// keys are allowed — a key this process generates and forgets.
	key, err := signingKey(cfg)
	if err != nil {
		return err
	}
	issuer, err := token.NewIssuer(key, cfg.FlowDocIssuer, cfg.FlowDocAudience, cfg.FlowDocTokenTTL)
	if err != nil {
		return fmt.Errorf("build token issuer: %w", err)
	}

	// Dex discovery, retried while the stack boots.
	provider, err := auth.WaitForProvider(ctx, providerWaitTimeout, providerWaitInterval, func(ctx context.Context) (auth.Provider, error) {
		return auth.NewOIDCProvider(ctx, cfg.OIDCIssuer, cfg.OIDCClientID, cfg.OIDCClientSecret, cfg.OIDCRedirectURL, cfg.OIDCScopes)
	})
	if err != nil {
		return fmt.Errorf("discover the oidc issuer %s: %w", cfg.OIDCIssuer, err)
	}

	// The server-side state: one store for logged-in browsers, one
	// for in-flight logins. Both live in memory; the showcase runs a
	// single instance.
	sessions := session.NewMemoryStore(cfg.SessionTTL)
	logins := auth.NewMemoryLoginStore(httpserver.DefaultLoginTTL)

	// The FlowDoc API: the metadata checker the collaboration-token
	// endpoint and proxy consult, the demo authorizer that decides tree
	// grants, and the proxy that carries the SPA's REST traffic with a
	// server-minted token instead of the browser's cookie.
	checker := flowdoc.NewAPIClient(cfg.APIUpstream, nil)
	authorizer, err := auth.NewDemoTreeAuthorizer(cfg.DemoBucket, cfg.DemoRole)
	if err != nil {
		return fmt.Errorf("build demo tree authorizer: %w", err)
	}
	upstream, err := url.Parse(cfg.APIUpstream)
	if err != nil {
		return fmt.Errorf("parse API_UPSTREAM %q: %w", cfg.APIUpstream, err)
	}
	tokens := httpserver.NewSessionTokenSource(sessions, issuer, checker, authorizer, appStore, cfg.CookieName, cfg.DemoBucket, cfg.DemoRole, nil)
	apiProxy := proxy.NewAPIProxy(upstream, tokens)

	// The SPA: the Vite build directory (or, under the embedspa tag,
	// the same files in the binary). A missing build answers 503 with
	// the build hint per request; the server still boots.
	build, err := webassets.FS(cfg.WebDir)
	if err != nil {
		return fmt.Errorf("open the spa build: %w", err)
	}

	handler := httpserver.New(cfg, httpserver.Deps{
		Issuer:     issuer,
		Sessions:   sessions,
		Logins:     logins,
		Provider:   provider,
		Checker:    checker,
		Authorizer: authorizer,
		APIProxy:   apiProxy,
		APITokens:  tokens,
		AppStore:   appStore,
		PdfStore:   appStore,
		Web:        webassets.NewHandler(build),
	})

	srv := &http.Server{
		Addr:              cfg.Addr,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	serveErr := make(chan error, 1)
	go func() {
		slog.Info("flowdoc listening", "addr", cfg.Addr, "publicUrl", cfg.PublicURL)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			serveErr <- err
		}
	}()

	select {
	case err := <-serveErr:
		return fmt.Errorf("serve: %w", err)
	case <-ctx.Done():
		slog.Info("shutdown signal received")
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		return fmt.Errorf("graceful shutdown: %w", err)
	}

	slog.Info("flowdoc stopped")
	return nil
}

// signingKey returns the Ed25519 key the BFF signs FlowDoc tokens
// with. A configured file is loaded (and created when ephemeral keys
// are allowed and the file does not exist); with no file configured,
// an ephemeral key is generated in memory only when the operator
// allowed it — a process that forgets its key on restart invalidates
// every outstanding token, so the default is to refuse to boot.
func signingKey(cfg config.Config) (ed25519.PrivateKey, error) {
	if cfg.SigningKeyFile != "" {
		key, err := token.LoadOrCreateSigningKey(cfg.SigningKeyFile, cfg.AllowEphemeralKey)
		if err != nil {
			return nil, fmt.Errorf("load signing key: %w", err)
		}
		return key, nil
	}
	if !cfg.AllowEphemeralKey {
		return nil, errors.New("no signing key configured: set BFF_SIGNING_KEY_FILE, or set BFF_ALLOW_EPHEMERAL_KEY=true for a key that lives only in this process")
	}
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("generate ephemeral signing key: %w", err)
	}
	return key, nil
}
