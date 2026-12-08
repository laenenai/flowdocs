// Package httpserver builds the HTTP surface of the flowdoc Go BFF.
package httpserver

import (
	"net/http"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/config"
)

// Deps carries the collaborators of the BFF (token issuer, session and login
// stores, OIDC provider, API proxy, SPA handler, ...). Later tasks add fields
// to it; it starts empty on purpose so New keeps a stable signature while the
// app grows.
type Deps struct{}

// New returns the HTTP handler for the BFF.
func New(cfg config.Config, deps Deps) http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		w.Write([]byte(`{"ok":true}`))
	})

	return mux
}
