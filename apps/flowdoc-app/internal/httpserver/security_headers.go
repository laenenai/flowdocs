// Security headers for the Go BFF: the PDF-safe Content-Security-Policy
// the SPA and every BFF answer carry, and the hardening headers beside
// it. See the ownership note on withSecurityHeaders for how this policy
// and the Node API's own (packages/server/src/security-headers.ts)
// split the responses between them.
package httpserver

import (
	"net/http"
	"strings"
)

// SecurityHeadersConfig is the security-header policy New wires from
// the BFF's configuration. config.Load owns validating it: a
// BFF_CSP_CONNECT_SRC that could split the header or inject a directive
// is refused at boot, so this middleware only ever stamps a value the
// configuration already proved safe.
type SecurityHeadersConfig struct {
	// CSPConnectSrc is the space-separated connect-src source list.
	// Empty means 'self'.
	CSPConnectSrc string
	// CSPReportOnly ships the policy as
	// Content-Security-Policy-Report-Only instead of the enforcing
	// Content-Security-Policy, for canary rollouts of policy changes.
	CSPReportOnly bool
	// HSTS adds Strict-Transport-Security to the responses the BFF
	// stamps. Off by default: development runs on plain HTTP, where
	// the header is at best ignored and at worst remembered.
	HSTS bool
}

// cspDirectives is the PDF-safe Content-Security-Policy baseline. Every
// directive is listed explicitly so that default-src 'none' never
// quietly widens one of them:
//
//   - script-src 'self' 'wasm-unsafe-eval' — app and docs assets are
//     same-origin; a WASM PDF renderer needs wasm-unsafe-eval. No
//     remote script origins and no full unsafe-eval.
//   - worker-src 'self' blob: — a blob-based PDF.js-style worker, and
//     nothing else.
//   - img-src 'self' blob: data: — same-origin assets plus the
//     blob/data images a PDF page renders into.
//   - style-src 'self' 'unsafe-inline' — bundled CSS plus the inline
//     styles the docs pages and editor inject.
//   - object-src 'none' — no plugin content; PDFs render in-app.
//   - frame-ancestors 'none' — nothing may embed this origin.
//   - base-uri 'none' — no <base> hijack of relative URLs.
//   - form-action 'self' — forms can only target this origin.
//
// connect-src is appended at construction from configuration so the
// SPA's API, SSE, and collaboration origins can be listed per
// deployment; everything else stays closed through default-src 'none'.
//
// The baseline is the one the Node API's own middleware stamps
// (packages/server/src/security-headers.ts), so both origins the
// browser talks to enforce the same PDF-safe policy.
const cspDirectives = "default-src 'none'; " +
	"script-src 'self' 'wasm-unsafe-eval'; " +
	"worker-src 'self' blob:; " +
	"img-src 'self' blob: data:; " +
	"style-src 'self' 'unsafe-inline'; " +
	"object-src 'none'; " +
	"frame-ancestors 'none'; " +
	"base-uri 'none'; " +
	"form-action 'self'"

// permissionsPolicy denies the browser's powerful features: this
// service needs none of them.
const permissionsPolicy = "accelerometer=(), camera=(), geolocation=(), gyroscope=(), " +
	"magnetometer=(), microphone=(), payment=(), usb=()"

// hstsMaxAge is the one-year Strict-Transport-Security lifetime. No
// includeSubDomains and no preload: the header may only pin the host
// the operator turned it on for, never every subdomain of a zone that
// was not audited for TLS first.
const hstsMaxAge = "max-age=31536000"

// withSecurityHeaders wraps the whole mux — the SPA, /healthz, the
// JWKS, the /bff family, and the /api proxy — with the PDF-safe
// security headers, built once at construction from cfg.
//
// CSP ownership is split by response, and the split lives here:
//
//   - The Node API owns the policy on proxied API responses. Its own
//     middleware already stamps the same baseline on everything it
//     serves, and the reverse proxy passes those headers through. The
//     BFF therefore stamps nothing under /api/: setting its own
//     Content-Security-Policy there would give one response two
//     policies — a browser enforces both — and a duplicated
//     X-Content-Type-Options can even read as "nosniff, nosniff",
//     which defeats nosniff. The BFF-generated answers under /api/
//     (the mint-failure 401, the 502 of an unreachable upstream, the
//     503 of an unwired proxy) carry no headers; they are static
//     phrases with no markup to protect.
//   - The BFF owns the policy on everything else: the SPA and its
//     assets, /healthz, the JWKS, the /bff family — error pages and
//     redirects included, because the headers are stamped before the
//     next handler runs, whatever it answers.
//
// The ResponseWriter is deliberately not wrapped: the next handler
// receives the original writer, so the proxy's streaming responses —
// its FlushInterval is -1, flush after every write — reach the browser
// as they happen and SSE is never buffered by this layer.
//
// COOP/COEP are deliberately not set yet, mirroring the Node API: no
// renderer needs cross-origin isolation today, and COEP require-corp
// would break every cross-origin image in existing documents.
func withSecurityHeaders(next http.Handler, cfg SecurityHeadersConfig) http.Handler {
	connectSrc := strings.TrimSpace(cfg.CSPConnectSrc)
	if connectSrc == "" {
		connectSrc = "'self'"
	}
	csp := cspDirectives + "; connect-src " + connectSrc + "; report-uri /api/csp-report"
	cspHeader := "Content-Security-Policy"
	if cfg.CSPReportOnly {
		cspHeader = "Content-Security-Policy-Report-Only"
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// The proxied /api/ subtree is the Node API's to head — see
		// the ownership note above. The mux's own canonical redirect
		// of /api (no trailing slash) is a BFF answer and stays
		// covered: it does not carry the prefix.
		if !strings.HasPrefix(r.URL.Path, "/api/") {
			w.Header().Set(cspHeader, csp)
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.Header().Set("Referrer-Policy", "no-referrer")
			w.Header().Set("Permissions-Policy", permissionsPolicy)
			if cfg.HSTS {
				w.Header().Set("Strict-Transport-Security", hstsMaxAge)
			}
		}
		next.ServeHTTP(w, r)
	})
}
