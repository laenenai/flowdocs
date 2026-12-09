// Package proxy forwards the SPA's authenticated REST traffic to the
// FlowDoc Node API. The browser calls relative /api paths with nothing
// but its session cookie; the handler this package returns swaps that
// cookie for a server-minted API token before the request leaves the
// BFF, so no credential or claim the browser carries — a forged
// Authorization header, the session cookie itself, spoofed Forwarded
// headers — can ever reach the API.
package proxy

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
)

// ErrUnauthenticated is what a TokenSource returns when the browser
// presents no live session. The proxy answers 401 without contacting
// the upstream: an anonymous request never becomes an API request.
var ErrUnauthenticated = errors.New("proxy: no live session for this api request")

// ErrForbidden is what a TokenSource returns when the browser has a live
// session but the addressed document is not a tree it may open. The proxy
// answers 403 without contacting the upstream, so a refused document can
// never borrow a broader bucket token.
var ErrForbidden = errors.New("proxy: document is not an authorized tree")

// ErrNotFound is what a TokenSource returns when the addressed document
// does not exist or is outside the session's scope. The proxy answers 404
// without contacting the upstream.
var ErrNotFound = errors.New("proxy: document not found")

// ErrUpstream is what a TokenSource returns when the metadata API could
// not answer the tree check. The proxy answers 502: the BFF spoke to the
// API, but not in a verdict it can act on, and no token is minted.
var ErrUpstream = errors.New("proxy: document metadata unavailable")

// TokenSource produces the FlowDoc API token for one request, minted
// fresh or reused from the session's cache. It receives the browser
// request's own context — so the mint honors the request's cancellation
// and deadlines — and the request itself, from which Task 8's
// implementation reads the session cookie, server-side. Returning
// ErrUnauthenticated, possibly wrapped, makes the proxy answer 401; any
// other error makes it answer 500. With a nil error it must return a
// non-empty token.
type TokenSource func(ctx context.Context, r *http.Request) (string, error)

// forwardingHeaders are the browser's claims about itself and the
// original request — who the client is, which host, port and scheme it
// used. The BFF can verify none of them and will not vouch for them,
// so every one is deleted from the outbound request. ReverseProxy then
// sets X-Forwarded-For to the one address the BFF itself observed.
var forwardingHeaders = []string{
	"Forwarded",
	"X-Forwarded-For",
	"X-Forwarded-Host",
	"X-Forwarded-Port",
	"X-Forwarded-Proto",
}

// apiProxy is the handler NewAPIProxy returns: mint first, then
// delegate to the reverse proxy. It holds no per-request state, so one
// value serves every request.
type apiProxy struct {
	tokens  TokenSource
	reverse *httputil.ReverseProxy
}

// Compile-time proof that the constructor's answer satisfies the
// interface the router mounts.
var _ http.Handler = apiProxy{}

// NewAPIProxy returns a handler that forwards the request it is given
// to upstream — method, path, query, body and content headers intact —
// with whatever Authorization the browser sent replaced by
// "Bearer <token>" from tokenSource.
//
// Status behavior, in the order the handler decides:
//
//   - tokenSource returns ErrUnauthenticated: 401, "session required".
//     The upstream is not contacted.
//   - tokenSource returns ErrForbidden: 403, "document not authorized".
//   - tokenSource returns ErrNotFound: 404, "document not found".
//   - tokenSource returns ErrUpstream: 502, "document metadata
//     unavailable". The upstream is not contacted: the BFF could not
//     verify the tree, so it mints nothing rather than falling back to a
//     broader token.
//   - tokenSource returns any other error: 500, "api token unavailable".
//     The upstream is not contacted either. A mint that fails outside
//     the verdict path is a fault in the BFF — a broken store, a key
//     that will not sign — and the browser cannot retry its way out of
//     it, so 500 is the honest answer; forwarding anyway would only
//     turn a server fault into a misleading API 401 or 403.
//   - the upstream cannot be reached: the reverse proxy's default, 502
//     with no body, the transport error on the standard log. Transport
//     errors carry no credentials, so that log stays safe.
//
// The minted token never appears in a body or log the proxy writes; its
// own error bodies are static phrases.
//
// FlushInterval is -1 — flush after every write — so the API's
// event-stream responses reach the browser as they happen. The
// transport is the default, which imposes no response deadline, so
// long-lived streams are never cut.
func NewAPIProxy(upstream *url.URL, tokenSource TokenSource) http.Handler {
	reverse := httputil.NewSingleHostReverseProxy(upstream)
	join := reverse.Director
	reverse.Director = func(req *http.Request) {
		// The standard join: the upstream's scheme, host and base
		// path, with the request's own path and query.
		join(req)
		// Strip the forwarding family again here, at the last point
		// before it matters. ReverseProxy appends the observed client
		// IP to whatever X-Forwarded-For the Director leaves behind,
		// so deleting it here is what leaves exactly one value: the
		// address the BFF saw in RemoteAddr, IPv6 included (the
		// appended value is net.SplitHostPort's host part, brackets
		// dropped).
		for _, header := range forwardingHeaders {
			req.Header.Del(header)
		}
		// That append only happens when RemoteAddr is a host:port
		// pair; net.SplitHostPort fails on a portless address and
		// ReverseProxy then leaves X-Forwarded-For unset. The upstream
		// still asks for the observed client IP, so the Director
		// supplies it from the unsplit address: as-is for a portless
		// IPv4 or hostname, brackets off a bare IPv6 literal. An empty
		// RemoteAddr names no client at all and stays unset — nothing,
		// rather than a value a browser could have influenced.
		if _, _, err := net.SplitHostPort(req.RemoteAddr); err != nil && req.RemoteAddr != "" {
			req.Header.Set("X-Forwarded-For", unbracket(req.RemoteAddr))
		}
	}
	reverse.FlushInterval = -1
	return apiProxy{tokens: tokenSource, reverse: reverse}
}

// unbracket strips the enclosing brackets from a bracketed IPv6
// literal ("[2001:db8::1]" becomes "2001:db8::1"), so an X-Forwarded-For
// the Director mints from a portless RemoteAddr is a bare address like
// the one ReverseProxy's own append produces. Every other address — a
// portless IPv4, a hostname, a bare IPv6 — passes through unchanged.
func unbracket(addr string) string {
	if strings.HasPrefix(addr, "[") && strings.HasSuffix(addr, "]") {
		return addr[1 : len(addr)-1]
	}
	return addr
}

// ServeHTTP mints the request's API token, then hands the request to
// the reverse proxy. The inbound request is never mutated: the handler
// clones it — under the same context, so a disconnecting browser
// cancels the upstream call — and strips the clone of every credential
// and claim the browser carried before the one server-minted
// credential goes on.
func (p apiProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	minted, err := p.tokens(r.Context(), r)
	if err != nil {
		switch {
		case errors.Is(err, ErrUnauthenticated):
			http.Error(w, "session required", http.StatusUnauthorized)
		case errors.Is(err, ErrForbidden):
			http.Error(w, "document not authorized", http.StatusForbidden)
		case errors.Is(err, ErrNotFound):
			http.Error(w, "document not found", http.StatusNotFound)
		case errors.Is(err, ErrUpstream):
			http.Error(w, "document metadata unavailable", http.StatusBadGateway)
		default:
			http.Error(w, "api token unavailable", http.StatusInternalServerError)
		}
		return
	}
	out := r.Clone(r.Context())
	// The session cookie is the browser's credential for the BFF, not
	// for the API, and a browser Authorization header is exactly what
	// this proxy exists to replace.
	out.Header.Del("Cookie")
	// The forwarding family goes too: claims the BFF cannot verify.
	// (They are deleted again inside the Director; see NewAPIProxy for
	// why the second deletion is the one that pins X-Forwarded-For.)
	for _, header := range forwardingHeaders {
		out.Header.Del(header)
	}
	// The one credential the API sees: the token this server minted.
	out.Header.Set("Authorization", "Bearer "+minted)
	p.reverse.ServeHTTP(w, out)
}
