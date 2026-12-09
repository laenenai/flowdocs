package config

import (
	"maps"
	"os"
	"slices"
	"strings"
	"testing"
	"time"
)

// allKeys lists every environment variable Load reads. Each test pins all of
// them with t.Setenv before running Load, so no value from the host
// environment can leak into a test; t.Setenv restores the host environment
// when the test ends.
var allKeys = []string{
	"BFF_ADDR",
	"BFF_PUBLIC_URL",
	"OIDC_ISSUER",
	"OIDC_CLIENT_ID",
	"OIDC_CLIENT_SECRET",
	"OIDC_REDIRECT_URL",
	"OIDC_SCOPES",
	"FLOWDOC_ISSUER",
	"FLOWDOC_AUDIENCE",
	"FLOWDOC_TOKEN_TTL",
	"BFF_SIGNING_KEY_FILE",
	"BFF_ALLOW_EPHEMERAL_KEY",
	"API_UPSTREAM",
	"COLLAB_URL",
	"APP_DATABASE_URL",
	"APP_AUTO_MIGRATE",
	"APP_DB_MAX_CONNS",
	"BFF_SESSION_TTL",
	"BFF_COOKIE_NAME",
	"BFF_SECURE_COOKIES",
	"FLOWDOC_DEMO_BUCKET",
	"FLOWDOC_DEMO_ROLE",
	"FLOWDOC_WEB_DIR",
}

// minimalEnv is the smallest environment Load accepts: every required
// variable is set and everything else is empty, so defaults apply.
var minimalEnv = map[string]string{
	"BFF_PUBLIC_URL":    "http://localhost:8088",
	"OIDC_ISSUER":       "http://localhost:5556/dex",
	"OIDC_CLIENT_ID":    "flowdoc-web",
	"OIDC_REDIRECT_URL": "http://localhost:5173/bff/callback",
	"FLOWDOC_ISSUER":    "http://localhost:8088",
	"FLOWDOC_AUDIENCE":  "flowdoc",
	"API_UPSTREAM":      "http://localhost:3000",
	"COLLAB_URL":        "ws://localhost:1234",
	"APP_DATABASE_URL":  "postgres://lexical@127.0.0.1:55432/flowdoc_app",
}

// setEnv pins every variable Load reads to a known state and then applies the
// given overrides, making each test independent of the host environment.
func setEnv(t *testing.T, overrides map[string]string) {
	t.Helper()
	for _, key := range allKeys {
		t.Setenv(key, "")
	}
	for key, value := range overrides {
		t.Setenv(key, value)
	}
}

// unset removes key from the environment until the test ends. The t.Setenv
// call registers the cleanup that restores the host's value afterwards.
func unset(t *testing.T, key string) {
	t.Helper()
	t.Setenv(key, "")
	if err := os.Unsetenv(key); err != nil {
		t.Fatalf("unset %s: %v", key, err)
	}
}

func TestLoadDefaults(t *testing.T) {
	setEnv(t, minimalEnv)

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v, want nil", err)
	}

	if cfg.Addr != ":8088" {
		t.Errorf("Addr = %q, want %q", cfg.Addr, ":8088")
	}
	if cfg.FlowDocTokenTTL != 5*time.Minute {
		t.Errorf("FlowDocTokenTTL = %v, want %v", cfg.FlowDocTokenTTL, 5*time.Minute)
	}
	if cfg.SessionTTL != 8*time.Hour {
		t.Errorf("SessionTTL = %v, want %v", cfg.SessionTTL, 8*time.Hour)
	}
	if cfg.CookieName != "flowdoc_sid" {
		t.Errorf("CookieName = %q, want %q", cfg.CookieName, "flowdoc_sid")
	}

	// Remaining defaults promised by the configuration contract.
	wantScopes := []string{"openid", "profile", "email", "offline_access"}
	if !slices.Equal(cfg.OIDCScopes, wantScopes) {
		t.Errorf("OIDCScopes = %v, want %v", cfg.OIDCScopes, wantScopes)
	}
	if cfg.SecureCookies {
		t.Error("SecureCookies = true, want false")
	}
	if cfg.DemoBucket != "default" {
		t.Errorf("DemoBucket = %q, want %q", cfg.DemoBucket, "default")
	}
	if cfg.DemoRole != "owner" {
		t.Errorf("DemoRole = %q, want %q", cfg.DemoRole, "owner")
	}
	if cfg.AppAutoMigrate {
		t.Error("AppAutoMigrate = true, want false")
	}
	if cfg.AppDBMaxConns != 4 {
		t.Errorf("AppDBMaxConns = %d, want 4", cfg.AppDBMaxConns)
	}
}

func TestLoadRequiresAppDatabase(t *testing.T) {
	setEnv(t, minimalEnv)
	unset(t, "APP_DATABASE_URL")

	_, err := Load()
	if err == nil {
		t.Fatal("Load() error = nil, want an error naming APP_DATABASE_URL")
	}
	if !strings.Contains(err.Error(), "APP_DATABASE_URL") {
		t.Errorf("Load() error = %q, want it to name APP_DATABASE_URL", err)
	}
}

func TestLoadRejectsInvalidAppDBMaxConns(t *testing.T) {
	for _, value := range []string{"0", "many"} {
		t.Run(value, func(t *testing.T) {
			env := maps.Clone(minimalEnv)
			env["APP_DB_MAX_CONNS"] = value
			setEnv(t, env)

			_, err := Load()
			if err == nil {
				t.Fatal("Load() error = nil, want an error naming APP_DB_MAX_CONNS")
			}
			if !strings.Contains(err.Error(), "APP_DB_MAX_CONNS") {
				t.Errorf("Load() error = %q, want it to name APP_DB_MAX_CONNS", err)
			}
		})
	}
}

func TestLoadRequiresOIDC(t *testing.T) {
	setEnv(t, minimalEnv)
	unset(t, "OIDC_ISSUER")

	_, err := Load()
	if err == nil {
		t.Fatal("Load() error = nil, want an error naming OIDC_ISSUER")
	}
	if !strings.Contains(err.Error(), "OIDC_ISSUER") {
		t.Errorf("Load() error = %q, want it to name OIDC_ISSUER", err)
	}
}

func TestLoadRejectsInvalidRole(t *testing.T) {
	env := maps.Clone(minimalEnv)
	env["FLOWDOC_DEMO_ROLE"] = "root"
	setEnv(t, env)

	_, err := Load()
	if err == nil {
		t.Fatal("Load() error = nil, want an error naming FLOWDOC_DEMO_ROLE")
	}
	if !strings.Contains(err.Error(), "FLOWDOC_DEMO_ROLE") {
		t.Errorf("Load() error = %q, want it to name FLOWDOC_DEMO_ROLE", err)
	}
}

func TestLoadRejectsInvalidDuration(t *testing.T) {
	env := maps.Clone(minimalEnv)
	env["FLOWDOC_TOKEN_TTL"] = "soon"
	setEnv(t, env)

	_, err := Load()
	if err == nil {
		t.Fatal("Load() error = nil, want an error naming FLOWDOC_TOKEN_TTL")
	}
	if !strings.Contains(err.Error(), "FLOWDOC_TOKEN_TTL") {
		t.Errorf("Load() error = %q, want it to name FLOWDOC_TOKEN_TTL", err)
	}
}

func TestLoadAcceptsTheFiveMinuteTokenCeiling(t *testing.T) {
	env := maps.Clone(minimalEnv)
	env["FLOWDOC_TOKEN_TTL"] = "5m"
	setEnv(t, env)

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v, want nil", err)
	}
	if cfg.FlowDocTokenTTL != 5*time.Minute {
		t.Errorf("FlowDocTokenTTL = %v, want 5m", cfg.FlowDocTokenTTL)
	}
}

func TestLoadRejectsATokenTTLOverFiveMinutes(t *testing.T) {
	env := maps.Clone(minimalEnv)
	env["FLOWDOC_TOKEN_TTL"] = "5m1s"
	setEnv(t, env)

	_, err := Load()
	if err == nil {
		t.Fatal("Load() error = nil, want an oversized-TTL error")
	}
	if !strings.Contains(err.Error(), "FLOWDOC_TOKEN_TTL") {
		t.Errorf("Load() error = %q, want it to name FLOWDOC_TOKEN_TTL", err)
	}
	if !strings.Contains(err.Error(), "5m") {
		t.Errorf("Load() error = %q, want it to name the 5m maximum", err)
	}
}

func TestLoadReadsWebDir(t *testing.T) {
	env := maps.Clone(minimalEnv)
	env["FLOWDOC_WEB_DIR"] = "/srv/flowdoc-web"
	// The SPA directory is configured with FLOWDOC_WEB_DIR; a BFF_WEB_DIR
	// value (the key this test once caught Load reading by mistake) must
	// have no effect.
	env["BFF_WEB_DIR"] = "/srv/ignored-bff-web"
	setEnv(t, env)

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v, want nil", err)
	}
	if cfg.WebDir != "/srv/flowdoc-web" {
		t.Errorf("WebDir = %q, want %q", cfg.WebDir, "/srv/flowdoc-web")
	}
}
