package httpserver

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/config"
)

// TestSecurityHeaders pins the PDF-safe policy on the SPA's responses:
// a WASM PDF renderer needs wasm-unsafe-eval, nothing may frame the
// app, and no response leaves without nosniff.
func TestSecurityHeaders(t *testing.T) {
	h := newRouterFixture(t)
	rec := httptest.NewRecorder()
	h.handler.ServeHTTP(rec, httptest.NewRequest("GET", "/", nil))
	if !strings.Contains(rec.Header().Get("Content-Security-Policy"), "wasm-unsafe-eval") {
		t.Fatal("missing wasm CSP")
	}
	if rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatal("missing nosniff")
	}
	if !strings.Contains(rec.Header().Get("Content-Security-Policy"), "frame-ancestors 'none'") {
		t.Fatal("missing frame policy")
	}
}

// defaultCSP is the policy the zero-value configuration builds: the
// baseline the Node API's middleware (packages/server/src/
// security-headers.ts) stamps, with connect-src defaulted to 'self'.
// The byte-for-byte pin keeps the two origins' policies from drifting.
const defaultCSP = "default-src 'none'; " +
	"script-src 'self' 'wasm-unsafe-eval'; " +
	"worker-src 'self' blob:; " +
	"img-src 'self' blob: data:; " +
	"style-src 'self' 'unsafe-inline'; " +
	"object-src 'none'; " +
	"frame-ancestors 'none'; " +
	"base-uri 'none'; " +
	"form-action 'self'; " +
	"connect-src 'self'; report-uri /api/csp-report"

// TestSecurityHeadersPinThePolicy pins the exact header values the BFF
// stamps, so a directive cannot change — or be dropped — silently.
func TestSecurityHeadersPinThePolicy(t *testing.T) {
	f := newRouterFixture(t)

	rec := f.do(http.MethodGet, "/")

	if got := rec.Header().Get("Content-Security-Policy"); got != defaultCSP {
		t.Errorf("Content-Security-Policy = %q, want %q", got, defaultCSP)
	}
	if got := rec.Header().Get("Permissions-Policy"); got != permissionsPolicy {
		t.Errorf("Permissions-Policy = %q, want %q", got, permissionsPolicy)
	}
	if got := rec.Header().Get("Referrer-Policy"); got != "no-referrer" {
		t.Errorf("Referrer-Policy = %q, want no-referrer", got)
	}
	if got := rec.Header().Values("Content-Security-Policy"); len(got) != 1 {
		t.Errorf("Content-Security-Policy appears %d times, want exactly one policy", len(got))
	}
	if got := rec.Header().Get("Strict-Transport-Security"); got != "" {
		t.Errorf("Strict-Transport-Security = %q, want empty: HSTS is opt-in", got)
	}
}

// TestSecurityHeadersCoverEveryBFFAnswer pins that the whole mux is
// wrapped: the SPA and its assets, the liveness probe, the JWKS, the
// /bff family — and, because the headers are stamped before the next
// handler runs, the error answers too (a 404 under a reserved prefix,
// the 503 of missing wiring). An error page is still a page from this
// origin, and it leaves with the policy.
func TestSecurityHeadersCoverEveryBFFAnswer(t *testing.T) {
	f := newRouterFixture(t)

	for _, target := range []string{
		"/",                      // the SPA shell
		"/doc/123",               // a client-side route
		"/assets/app.js",         // a build file
		"/healthz",               // the liveness probe
		"/.well-known/jwks.json", // the JWKS
		"/bff/config",            // the boot configuration
		"/bff/session",           // the session endpoint
		"/bff/nope",              // 404 under a reserved prefix
		"/bff/people",            // 503: no app store wired in the fixture
	} {
		t.Run(target, func(t *testing.T) {
			rec := f.do(http.MethodGet, target)

			if got := rec.Header().Get("Content-Security-Policy"); got != defaultCSP {
				t.Errorf("Content-Security-Policy = %q, want the PDF-safe policy", got)
			}
			if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
				t.Errorf("X-Content-Type-Options = %q, want nosniff", got)
			}
		})
	}
}

// TestSecurityHeadersCoverUnwired503 pins the constructor's 503 path
// through the middleware: a router with nothing wired still answers
// every route with the policy, never a bare 503.
func TestSecurityHeadersCoverUnwired503(t *testing.T) {
	handler := New(config.Config{}, Deps{})

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))

	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusServiceUnavailable)
	}
	if got := rec.Header().Get("Content-Security-Policy"); got != defaultCSP {
		t.Errorf("Content-Security-Policy = %q, want the PDF-safe policy on the 503 too", got)
	}
	if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Errorf("X-Content-Type-Options = %q, want nosniff", got)
	}
}

// TestSecurityHeadersConfiguredConnectSrc pins the deployment knob: the
// configured source list — here the collaboration WebSocket origin a
// real deployment must list — lands in connect-src verbatim.
func TestSecurityHeadersConfiguredConnectSrc(t *testing.T) {
	handler := New(config.Config{
		CSPConnectSrc: "'self' wss://collab.example/ws",
	}, Deps{})

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))

	want := defaultCSP[:strings.Index(defaultCSP, "connect-src")] + "connect-src 'self' wss://collab.example/ws; report-uri /api/csp-report"
	if got := rec.Header().Get("Content-Security-Policy"); got != want {
		t.Errorf("Content-Security-Policy = %q, want %q", got, want)
	}
}

// TestSecurityHeadersReportOnly pins the canary mode: the same policy
// ships as Content-Security-Policy-Report-Only, and the enforcing
// header is absent — report-only must never double as enforcement.
func TestSecurityHeadersReportOnly(t *testing.T) {
	handler := New(config.Config{CSPReportOnly: true}, Deps{})

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))

	if got := rec.Header().Get("Content-Security-Policy-Report-Only"); got != defaultCSP {
		t.Errorf("Content-Security-Policy-Report-Only = %q, want the PDF-safe policy", got)
	}
	if got := rec.Header().Get("Content-Security-Policy"); got != "" {
		t.Errorf("Content-Security-Policy = %q, want empty in report-only mode", got)
	}
}

// TestSecurityHeadersHSTS pins the opt-in: HSTS appears only when
// configured, with the fixed one-year lifetime.
func TestSecurityHeadersHSTS(t *testing.T) {
	t.Run("default off", func(t *testing.T) {
		rec := httptest.NewRecorder()
		New(config.Config{}, Deps{}).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))

		if got := rec.Header().Get("Strict-Transport-Security"); got != "" {
			t.Errorf("Strict-Transport-Security = %q, want empty in the default (dev) configuration", got)
		}
	})
	t.Run("on when configured", func(t *testing.T) {
		rec := httptest.NewRecorder()
		New(config.Config{HSTS: true}, Deps{}).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))

		if got := rec.Header().Get("Strict-Transport-Security"); got != hstsMaxAge {
			t.Errorf("Strict-Transport-Security = %q, want %q", got, hstsMaxAge)
		}
	})
}

// nodeAPICSP stands in for the policy the Node API's own middleware
// stamps on every response it serves — the same baseline, but a
// recognisably different value, so the test can tell whose header
// reached the browser.
const nodeAPICSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'"

// TestProxiedAPIResponsesCarryTheNodeAPICSP pins the ownership split:
// under /api/ the Node API owns the headers, so the proxied response
// carries exactly the policy the upstream stamped — one, not two. A
// second Content-Security-Policy from the BFF would be enforced
// alongside the upstream's, and a duplicated X-Content-Type-Options
// can even read as "nosniff, nosniff", defeating nosniff.
func TestProxiedAPIResponsesCarryTheNodeAPICSP(t *testing.T) {
	nodeAPI := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Security-Policy", nodeAPICSP)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(http.StatusOK)
	})
	handler := New(config.Config{HSTS: true}, Deps{APIProxy: nodeAPI})

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/documents", nil))

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusOK)
	}
	if got := rec.Header().Values("Content-Security-Policy"); len(got) != 1 || got[0] != nodeAPICSP {
		t.Errorf("Content-Security-Policy = %q, want exactly the Node API's %q", got, nodeAPICSP)
	}
	if got := rec.Header().Values("X-Content-Type-Options"); len(got) != 1 || got[0] != "nosniff" {
		t.Errorf("X-Content-Type-Options = %q, want exactly one nosniff", got)
	}
	if got := rec.Header().Get("Strict-Transport-Security"); got != "" {
		t.Errorf("Strict-Transport-Security = %q, want empty: under /api/ the BFF stamps nothing", got)
	}

	// The mux's canonical redirect of /api is a BFF answer, not a
	// proxied one, so it leaves with the BFF's own policy.
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api", nil))
	if rec.Code != http.StatusTemporaryRedirect {
		t.Fatalf("GET /api: status = %d, want %d", rec.Code, http.StatusTemporaryRedirect)
	}
	if got := rec.Header().Get("Content-Security-Policy"); got != defaultCSP {
		t.Errorf("GET /api: Content-Security-Policy = %q, want the BFF's policy on its own redirect", got)
	}
}

// TestWithSecurityHeadersDoesNotBufferStreams pins the SSE guarantee:
// the middleware never wraps the ResponseWriter, so the next handler
// still sees the http.Flusher and every flush reaches the browser as it
// happens — the proxy's FlushInterval -1 stays effective under the
// header layer. Both sides of the ownership split are exercised: a
// path the middleware stamps (under /bff) and one it leaves to the
// upstream (under /api).
func TestWithSecurityHeadersDoesNotBufferStreams(t *testing.T) {
	for _, target := range []string{"/bff/events", "/api/events"} {
		t.Run(target, func(t *testing.T) {
			var handlerSawFlusher bool
			stream := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				flusher, ok := w.(http.Flusher)
				handlerSawFlusher = ok
				_, _ = w.Write([]byte("event: ping\n\n"))
				if ok {
					flusher.Flush()
				}
			})

			rec := httptest.NewRecorder()
			withSecurityHeaders(stream, SecurityHeadersConfig{}).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, target, nil))

			if !handlerSawFlusher {
				t.Fatal("the handler did not receive an http.Flusher: the middleware wrapped the ResponseWriter and would buffer SSE")
			}
			if !rec.Flushed {
				t.Error("the flush did not reach the recorder: the middleware buffers streamed responses")
			}
			if got := rec.Body.String(); got != "event: ping\n\n" {
				t.Errorf("body = %q, want the streamed event", got)
			}
		})
	}
}
