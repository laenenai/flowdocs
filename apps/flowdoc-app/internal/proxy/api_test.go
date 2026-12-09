package proxy

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

// mintedToken is the fixed token the tests' token sources answer with,
// so the assertions can pin exactly what crossed to the API.
const mintedToken = "minted"

// streamTimeout bounds every wait on the proxied stream, so a proxy
// that fails to flush (or a hung upstream) fails the test instead of
// hanging it.
const streamTimeout = 5 * time.Second

// documentPathID is a version-4 UUID shaped like the document ids the
// proxy's document-verdict tests address.
const documentPathID = "123e4567-e89b-42d3-a456-426614174000"

// mintingTokens hands the fixed test token to every request.
func mintingTokens(context.Context, *http.Request) (string, error) {
	return mintedToken, nil
}

// apiRequest is a snapshot of one request the fake API received.
type apiRequest struct {
	method   string
	path     string
	rawQuery string
	header   http.Header
	body     string
}

// fakeAPI stands in for the FlowDoc Node API: it counts the requests
// that crossed the proxy and snapshots the last one, so the tests can
// assert exactly what the API saw.
type fakeAPI struct {
	mu    sync.Mutex
	calls int
	last  apiRequest
}

// serve answers 200 with a fixed body and records what arrived.
func (f *fakeAPI) serve(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(r.Body)
	if err != nil {
		http.Error(w, "api read failed", http.StatusInternalServerError)
		return
	}
	f.mu.Lock()
	f.calls++
	f.last = apiRequest{
		method:   r.Method,
		path:     r.URL.Path,
		rawQuery: r.URL.RawQuery,
		header:   r.Header.Clone(),
		body:     string(body),
	}
	f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(`{"ok":true}`))
}

// snapshot returns how many requests arrived and the last one.
func (f *fakeAPI) snapshot() (int, apiRequest) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls, f.last
}

// startFakeAPI serves the fake API (under base, "" for no base path)
// and stops it when the test ends.
func startFakeAPI(t *testing.T, base string) (*fakeAPI, *url.URL) {
	t.Helper()
	f := &fakeAPI{}
	server := httptest.NewServer(http.HandlerFunc(f.serve))
	t.Cleanup(server.Close)
	return f, mustParseURL(t, server.URL+base)
}

// mustParseURL parses raw or fails the test.
func mustParseURL(t *testing.T, raw string) *url.URL {
	t.Helper()
	parsed, err := url.Parse(raw)
	if err != nil {
		t.Fatalf("url.Parse(%q) error = %v, want nil", raw, err)
	}
	return parsed
}

// observed records the client address of the server that faces the
// proxy, so a test can pin X-Forwarded-For to exactly that address.
type observed struct {
	mu   sync.Mutex
	addr string
}

// front wraps the proxy in the server the browser talks to and records
// the client address that server observed for the request.
func (o *observed) front(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		o.mu.Lock()
		o.addr = r.RemoteAddr
		o.mu.Unlock()
		next.ServeHTTP(w, r)
	})
}

// host is the observed client address without its port, so the
// assertion reads exactly what the proxy had to reproduce.
func (o *observed) host() string {
	o.mu.Lock()
	defer o.mu.Unlock()
	if host, _, err := net.SplitHostPort(o.addr); err == nil {
		return host
	}
	return o.addr
}

// contextKey is the tests' private context key type.
type contextKey struct{}

// TestProxyInjectsAuthAndStripsClientHeaders walks the whole chain —
// browser, proxy, API — with every credential and claim a browser
// must not be able to smuggle through: a forged bearer token, the
// BFF's own session cookie, and client claims about its address,
// scheme and host.
func TestProxyInjectsAuthAndStripsClientHeaders(t *testing.T) {
	api, upstream := startFakeAPI(t, "")
	client := &observed{}
	front := httptest.NewServer(client.front(NewAPIProxy(upstream, mintingTokens)))
	t.Cleanup(front.Close)

	request, err := http.NewRequest(http.MethodGet, front.URL+"/api/documents", nil)
	if err != nil {
		t.Fatalf("http.NewRequest error = %v, want nil", err)
	}
	request.Header.Set("Authorization", "Bearer attacker")
	request.Header.Set("Cookie", "flowdoc_sid=x")
	request.Header.Set("X-Forwarded-For", "1.2.3.4")
	request.Header.Set("X-Forwarded-Proto", "https")
	request.Header.Set("X-Forwarded-Host", "evil.example")
	request.Header.Set("Forwarded", "for=9.9.9.9")

	response, err := front.Client().Do(request)
	if err != nil {
		t.Fatalf("GET /api/documents error = %v, want nil", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want %d", response.StatusCode, http.StatusOK)
	}
	body, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatalf("reading response body error = %v, want nil", err)
	}
	if string(body) != `{"ok":true}` {
		t.Errorf("response body = %q, want %q", body, `{"ok":true}`)
	}

	calls, seen := api.snapshot()
	if calls != 1 {
		t.Fatalf("upstream calls = %d, want 1", calls)
	}
	if got := seen.header.Get("Authorization"); got != "Bearer "+mintedToken {
		t.Errorf("upstream Authorization = %q, want %q", got, "Bearer "+mintedToken)
	}
	if values := seen.header.Values("Authorization"); len(values) != 1 {
		t.Errorf("upstream Authorization values = %q, want exactly one", values)
	}
	if _, ok := seen.header["Cookie"]; ok {
		t.Error("upstream saw a Cookie header; want none")
	}
	if values := seen.header.Values("X-Forwarded-For"); len(values) != 1 || values[0] != client.host() {
		t.Errorf("upstream X-Forwarded-For = %q, want exactly [%q]", values, client.host())
	}
	if got := client.host(); got == "1.2.3.4" {
		t.Errorf("upstream X-Forwarded-For repeated the browser-supplied %q", got)
	}
	for _, header := range []string{"Forwarded", "X-Forwarded-Host", "X-Forwarded-Proto"} {
		if _, ok := seen.header[http.CanonicalHeaderKey(header)]; ok {
			t.Errorf("upstream saw %s; want it stripped", header)
		}
	}
}

// TestProxyPreservesMethodPathBody checks the request the API came for
// is the request the browser sent: same method, path, query, body and
// content type, and the API's answer passed back through untouched.
func TestProxyPreservesMethodPathBody(t *testing.T) {
	api, upstream := startFakeAPI(t, "")
	handler := NewAPIProxy(upstream, mintingTokens)

	const document = `{"title":"Notes"}`
	request := httptest.NewRequest(http.MethodPost, "/api/documents?include=content", strings.NewReader(document))
	request.Header.Set("Content-Type", "application/json")
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)

	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d", recorder.Code, http.StatusOK)
	}
	if got := recorder.Body.String(); got != `{"ok":true}` {
		t.Errorf("response body = %q, want %q", got, `{"ok":true}`)
	}
	calls, seen := api.snapshot()
	if calls != 1 {
		t.Fatalf("upstream calls = %d, want 1", calls)
	}
	if seen.method != http.MethodPost {
		t.Errorf("upstream method = %q, want %q", seen.method, http.MethodPost)
	}
	if seen.path != "/api/documents" {
		t.Errorf("upstream path = %q, want %q", seen.path, "/api/documents")
	}
	if seen.rawQuery != "include=content" {
		t.Errorf("upstream query = %q, want %q", seen.rawQuery, "include=content")
	}
	if seen.body != document {
		t.Errorf("upstream body = %q, want %q", seen.body, document)
	}
	if got := seen.header.Get("Content-Type"); got != "application/json" {
		t.Errorf("upstream Content-Type = %q, want %q", got, "application/json")
	}
}

// TestProxyUnauthenticated pins the anonymous path: the token source
// wraps ErrUnauthenticated, the browser is answered 401, and the API
// is never asked anything.
func TestProxyUnauthenticated(t *testing.T) {
	api, upstream := startFakeAPI(t, "")
	noSession := func(context.Context, *http.Request) (string, error) {
		return "", fmt.Errorf("session store: %w", ErrUnauthenticated)
	}
	handler := NewAPIProxy(upstream, noSession)

	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/documents", nil))

	if recorder.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want %d", recorder.Code, http.StatusUnauthorized)
	}
	if calls, _ := api.snapshot(); calls != 0 {
		t.Errorf("upstream calls = %d, want 0: an anonymous request must never reach the API", calls)
	}
}

// TestProxyTokenSourceFailure pins the broken-server path: a token
// source error that is not ErrUnauthenticated answers 500 and still
// keeps the request away from the API.
func TestProxyTokenSourceFailure(t *testing.T) {
	api, upstream := startFakeAPI(t, "")
	broken := func(context.Context, *http.Request) (string, error) {
		return "", errors.New("token source: signing key unavailable")
	}
	handler := NewAPIProxy(upstream, broken)

	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/documents", nil))

	if recorder.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want %d", recorder.Code, http.StatusInternalServerError)
	}
	if calls, _ := api.snapshot(); calls != 0 {
		t.Errorf("upstream calls = %d, want 0: a failed mint must never reach the API", calls)
	}
}

// TestProxyDocumentVerdicts pins the fail-closed document statuses: a
// token source that refuses a document answers 403, a missing one 404,
// and a metadata outage 502, and none of them reaches the upstream.
func TestProxyDocumentVerdicts(t *testing.T) {
	for name, tc := range map[string]struct {
		err  error
		want int
	}{
		"refused document": {fmt.Errorf("metadata: %w", ErrForbidden), http.StatusForbidden},
		"missing document": {fmt.Errorf("metadata: %w", ErrNotFound), http.StatusNotFound},
		"metadata outage":  {fmt.Errorf("metadata: %w", ErrUpstream), http.StatusBadGateway},
	} {
		t.Run(name, func(t *testing.T) {
			api, upstream := startFakeAPI(t, "")
			verdict := func(context.Context, *http.Request) (string, error) {
				return "", tc.err
			}
			handler := NewAPIProxy(upstream, verdict)

			recorder := httptest.NewRecorder()
			handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/documents/"+documentPathID, nil))

			if recorder.Code != tc.want {
				t.Fatalf("status = %d, want %d", recorder.Code, tc.want)
			}
			if calls, _ := api.snapshot(); calls != 0 {
				t.Errorf("upstream calls = %d, want 0: a failed verdict must never reach the API", calls)
			}
		})
	}
}

// TestProxyTokenSourceReceivesRequestContext checks the token source
// mints under the browser request's own context: its values are
// visible and its cancellation reaches the minting call.
func TestProxyTokenSourceReceivesRequestContext(t *testing.T) {
	_, upstream := startFakeAPI(t, "")
	var minted context.Context
	minting := func(ctx context.Context, _ *http.Request) (string, error) {
		minted = ctx
		return mintedToken, nil
	}
	handler := NewAPIProxy(upstream, minting)

	ctx, cancel := context.WithCancel(context.WithValue(context.Background(), contextKey{}, "sentinel"))
	defer cancel()
	request := httptest.NewRequest(http.MethodGet, "/api/documents", nil).WithContext(ctx)
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)

	if minted == nil {
		t.Fatal("token source was never called")
	}
	if got, ok := minted.Value(contextKey{}).(string); !ok || got != "sentinel" {
		t.Errorf("token source context value = %v, want %q", minted.Value(contextKey{}), "sentinel")
	}
	cancel()
	select {
	case <-minted.Done():
	case <-time.After(streamTimeout):
		t.Error("canceling the browser's request context did not cancel the token source's context")
	}
}

// TestProxyJoinsUpstreamBasePath checks that an upstream with a base
// path receives the request path joined onto it.
func TestProxyJoinsUpstreamBasePath(t *testing.T) {
	api, upstream := startFakeAPI(t, "/base")
	handler := NewAPIProxy(upstream, mintingTokens)

	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/documents", nil))

	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d", recorder.Code, http.StatusOK)
	}
	calls, seen := api.snapshot()
	if calls != 1 {
		t.Fatalf("upstream calls = %d, want 1", calls)
	}
	if seen.path != "/base/api/documents" {
		t.Errorf("upstream path = %q, want %q", seen.path, "/base/api/documents")
	}
}

// TestProxyForwardedForWithoutPort pins the portless RemoteAddr path:
// ReverseProxy appends the observed client IP only when it can split a
// host:port pair out of RemoteAddr, so for a portless address the
// Director must supply the address itself — with the brackets stripped
// from a bare IPv6 literal, and a forged browser value overwritten, not
// appended.
func TestProxyForwardedForWithoutPort(t *testing.T) {
	for _, test := range []struct {
		remoteAddr string
		want       string
	}{
		{remoteAddr: "203.0.113.7", want: "203.0.113.7"},
		{remoteAddr: "[2001:db8::1]", want: "2001:db8::1"},
	} {
		t.Run(test.remoteAddr, func(t *testing.T) {
			api, upstream := startFakeAPI(t, "")
			handler := NewAPIProxy(upstream, mintingTokens)

			request := httptest.NewRequest(http.MethodGet, "/api/documents", nil)
			request.RemoteAddr = test.remoteAddr
			request.Header.Set("X-Forwarded-For", "1.2.3.4")
			recorder := httptest.NewRecorder()
			handler.ServeHTTP(recorder, request)

			if recorder.Code != http.StatusOK {
				t.Fatalf("status = %d, want %d", recorder.Code, http.StatusOK)
			}
			calls, seen := api.snapshot()
			if calls != 1 {
				t.Fatalf("upstream calls = %d, want 1", calls)
			}
			if values := seen.header.Values("X-Forwarded-For"); len(values) != 1 || values[0] != test.want {
				t.Errorf("upstream X-Forwarded-For = %q, want exactly [%q] and no 1.2.3.4", values, test.want)
			}
		})
	}
}

// TestProxyStreams checks the proxy flushes as it forwards: the first
// chunk must reach the browser while the upstream is still holding the
// second one back, which only a proxy that flushes immediately can do.
func TestProxyStreams(t *testing.T) {
	// release is the upstream's second chunk: the test holds it until
	// the first chunk has crossed the proxy.
	release := make(chan struct{})
	var letGoOnce sync.Once
	letGo := func() { letGoOnce.Do(func() { close(release) }) }
	// A failing assertion must not leave the upstream waiting forever.
	t.Cleanup(letGo)

	const first, second = "chunk-1", "chunk-2"
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(first))
		w.(http.Flusher).Flush()
		select {
		case <-release:
		case <-r.Context().Done():
			return
		}
		_, _ = w.Write([]byte(second))
	}))
	t.Cleanup(upstream.Close)

	front := httptest.NewServer(NewAPIProxy(mustParseURL(t, upstream.URL), mintingTokens))
	t.Cleanup(front.Close)

	response, err := front.Client().Get(front.URL + "/api/events")
	if err != nil {
		t.Fatalf("GET /api/events error = %v, want nil", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want %d", response.StatusCode, http.StatusOK)
	}

	if got := readChunk(t, response.Body, len(first)); got != first {
		t.Errorf("first chunk = %q, want %q (the proxy did not flush it before the upstream finished)", got, first)
	}
	letGo()
	if got := readChunk(t, response.Body, len(second)); got != second {
		t.Errorf("second chunk = %q, want %q", got, second)
	}
}

// readChunk reads exactly n bytes under a deadline, so a proxy that
// buffers its stream cannot hang the test.
func readChunk(t *testing.T, body io.Reader, n int) string {
	t.Helper()
	type result struct {
		data string
		err  error
	}
	read := make(chan result, 1)
	go func() {
		buffer := make([]byte, n)
		_, err := io.ReadFull(body, buffer)
		read <- result{data: string(buffer), err: err}
	}()
	select {
	case got := <-read:
		if got.err != nil {
			t.Fatalf("reading %d bytes from the stream error = %v, want nil", n, got.err)
		}
		return got.data
	case <-time.After(streamTimeout):
		t.Fatalf("timed out waiting for %d bytes from the stream", n)
		return ""
	}
}
