// Package config loads the Go BFF configuration from the environment.
package config

import (
	"fmt"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Demo roles recognised by the BFF, ordered from least to most privileged.
const (
	RoleViewer    = "viewer"
	RoleCommenter = "commenter"
	RoleEditor    = "editor"
	RoleReviewer  = "reviewer"
	RoleOwner     = "owner"
)

var validRoles = []string{RoleViewer, RoleCommenter, RoleEditor, RoleReviewer, RoleOwner}

const defaultScopes = "openid,profile,email,offline_access"

// maxFlowDocTokenTTL is the plan's five-minute ceiling for a
// collaboration/API token. Configuring more is a boot-time error, so a
// token the server would reject is never minted.
const maxFlowDocTokenTTL = 5 * time.Minute

// Config is the runtime configuration of the flowdoc Go BFF.
type Config struct {
	Addr              string
	PublicURL         string
	OIDCIssuer        string
	OIDCClientID      string
	OIDCClientSecret  string
	OIDCRedirectURL   string
	OIDCScopes        []string
	FlowDocIssuer     string
	FlowDocAudience   string
	FlowDocTokenTTL   time.Duration
	SigningKeyFile    string
	AllowEphemeralKey bool
	APIUpstream       string
	CollabURL         string
	AppDatabaseURL    string
	AppAutoMigrate    bool
	AppDBMaxConns     int
	SessionTTL        time.Duration
	CookieName        string
	SecureCookies     bool
	DemoBucket        string
	DemoRole          string
	WebDir            string
}

// Load reads the BFF configuration from the environment, applies defaults,
// and validates the result. An unset variable and a variable set to the
// empty string behave identically: optional variables fall back to their
// default, required variables fail with an error naming the variable.
// All other failures (unparsable durations or booleans, unknown roles) also
// name the offending variable.
func Load() (Config, error) {
	var (
		cfg Config
		err error
	)

	// Optional strings with defaults.
	cfg.Addr = optional("BFF_ADDR", ":8088")
	cfg.CookieName = optional("BFF_COOKIE_NAME", "flowdoc_sid")
	cfg.DemoBucket = optional("FLOWDOC_DEMO_BUCKET", "default")
	cfg.OIDCClientSecret = optional("OIDC_CLIENT_SECRET", "")
	cfg.SigningKeyFile = optional("BFF_SIGNING_KEY_FILE", "")
	cfg.WebDir = optional("FLOWDOC_WEB_DIR", "")

	// Required strings: the app cannot form OIDC requests, sign tokens,
	// proxy the API, or point clients at the collab server without them.
	for _, field := range []struct {
		key string
		dst *string
	}{
		{"BFF_PUBLIC_URL", &cfg.PublicURL},
		{"OIDC_ISSUER", &cfg.OIDCIssuer},
		{"OIDC_CLIENT_ID", &cfg.OIDCClientID},
		{"OIDC_REDIRECT_URL", &cfg.OIDCRedirectURL},
		{"FLOWDOC_ISSUER", &cfg.FlowDocIssuer},
		{"FLOWDOC_AUDIENCE", &cfg.FlowDocAudience},
		{"API_UPSTREAM", &cfg.APIUpstream},
		{"COLLAB_URL", &cfg.CollabURL},
		{"APP_DATABASE_URL", &cfg.AppDatabaseURL},
	} {
		if *field.dst, err = require(field.key); err != nil {
			return Config{}, err
		}
	}

	// Durations. The collaboration token is deliberately short-lived: the
	// plan caps it at five minutes, and the server rejects anything over
	// fifteen. A larger configured value is refused at boot rather than
	// silently minting tokens the server would discard.
	if cfg.FlowDocTokenTTL, err = duration("FLOWDOC_TOKEN_TTL", "5m"); err != nil {
		return Config{}, err
	}
	if cfg.FlowDocTokenTTL > maxFlowDocTokenTTL {
		return Config{}, fmt.Errorf(
			"FLOWDOC_TOKEN_TTL %s exceeds the 5m maximum",
			cfg.FlowDocTokenTTL,
		)
	}
	if cfg.SessionTTL, err = duration("BFF_SESSION_TTL", "8h"); err != nil {
		return Config{}, err
	}

	// Booleans.
	if cfg.SecureCookies, err = boolean("BFF_SECURE_COOKIES", false); err != nil {
		return Config{}, err
	}
	if cfg.AllowEphemeralKey, err = boolean("BFF_ALLOW_EPHEMERAL_KEY", false); err != nil {
		return Config{}, err
	}
	if cfg.AppAutoMigrate, err = boolean("APP_AUTO_MIGRATE", false); err != nil {
		return Config{}, err
	}

	// Integers.
	if cfg.AppDBMaxConns, err = positiveInt("APP_DB_MAX_CONNS", 4); err != nil {
		return Config{}, err
	}

	// Scopes.
	cfg.OIDCScopes = scopeList("OIDC_SCOPES", defaultScopes)

	// Demo role.
	cfg.DemoRole = optional("FLOWDOC_DEMO_ROLE", RoleOwner)
	if !slices.Contains(validRoles, cfg.DemoRole) {
		return Config{}, fmt.Errorf("invalid FLOWDOC_DEMO_ROLE %q: must be one of %s", cfg.DemoRole, strings.Join(validRoles, ", "))
	}

	return cfg, nil
}

// require returns the value of the environment variable named key. It fails
// when the variable is unset or empty.
func require(key string) (string, error) {
	value, ok := os.LookupEnv(key)
	if !ok || value == "" {
		return "", fmt.Errorf("%s is required", key)
	}
	return value, nil
}

// optional returns the value of the environment variable named key, or
// fallback when the variable is unset or empty.
func optional(key, fallback string) string {
	value, ok := os.LookupEnv(key)
	if !ok || value == "" {
		return fallback
	}
	return value
}

// duration parses the environment variable named key as a duration, or
// returns fallback when the variable is unset or empty. Durations must be
// positive.
func duration(key, fallback string) (time.Duration, error) {
	value, ok := os.LookupEnv(key)
	if !ok || value == "" {
		return time.ParseDuration(fallback)
	}
	parsed, err := time.ParseDuration(value)
	if err != nil {
		return 0, fmt.Errorf("invalid %s %q: %w", key, value, err)
	}
	if parsed <= 0 {
		return 0, fmt.Errorf("%s must be positive, got %s", key, parsed)
	}
	return parsed, nil
}

// boolean parses the environment variable named key with strconv.ParseBool,
// or returns fallback when the variable is unset or empty.
func boolean(key string, fallback bool) (bool, error) {
	value, ok := os.LookupEnv(key)
	if !ok || value == "" {
		return fallback, nil
	}
	parsed, err := strconv.ParseBool(value)
	if err != nil {
		return false, fmt.Errorf("invalid %s %q: %w", key, value, err)
	}
	return parsed, nil
}

// positiveInt parses the environment variable named key as a positive integer,
// or returns fallback when the variable is unset or empty.
func positiveInt(key string, fallback int) (int, error) {
	value := optional(key, strconv.Itoa(fallback))
	parsed, err := strconv.Atoi(value)
	if err != nil {
		return 0, fmt.Errorf("invalid %s %q: %w", key, value, err)
	}
	if parsed <= 0 {
		return 0, fmt.Errorf("%s must be positive, got %d", key, parsed)
	}
	return parsed, nil
}

// scopeList splits the comma-separated environment variable named key into
// trimmed, non-empty entries, or returns the parsed fallback when the variable
// is unset or empty.
func scopeList(key, fallback string) []string {
	value, ok := os.LookupEnv(key)
	if !ok || value == "" {
		value = fallback
	}
	scopes := make([]string, 0, 4)
	for _, scope := range strings.Split(value, ",") {
		if scope = strings.TrimSpace(scope); scope != "" {
			scopes = append(scopes, scope)
		}
	}
	return scopes
}
