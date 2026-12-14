package httpserver

import (
	"bytes"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/config"
)

type capturedCSPRequest struct {
	method string
	path   string
	header http.Header
	body   string
}

type cspUpstream struct {
	mu       sync.Mutex
	requests []capturedCSPRequest
	status   int
}

func (u *cspUpstream) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	u.mu.Lock()
	u.requests = append(u.requests, capturedCSPRequest{method: r.Method, path: r.URL.Path, header: r.Header.Clone(), body: string(body)})
	u.mu.Unlock()
	w.WriteHeader(u.status)
}

func (u *cspUpstream) last() capturedCSPRequest {
	u.mu.Lock()
	defer u.mu.Unlock()
	if len(u.requests) == 0 {
		return capturedCSPRequest{}
	}
	return u.requests[len(u.requests)-1]
}

func newCSPRouter(t *testing.T, upstreamStatus int) (http.Handler, *cspUpstream) {
	t.Helper()
	upstream := &cspUpstream{status: upstreamStatus}
	server := httptest.NewServer(upstream)
	t.Cleanup(server.Close)
	return New(config.Config{APIUpstream: server.URL}, Deps{}), upstream
}

func TestCSPReportAcceptsWithoutSessionAndForwardsNoCredentials(t *testing.T) {
	handler, upstream := newCSPRouter(t, http.StatusInternalServerError)
	req := httptest.NewRequest(http.MethodPost, "/api/csp-report", strings.NewReader(`{"csp-report":{"effective-directive":"script-src"}}`))
	req.Header.Set("Authorization", "Bearer browser-secret")
	req.Header.Set("Cookie", "flowdoc_sid=browser-secret")
	req.Header.Set("Forwarded", "for=browser-secret")
	req.Header.Set("X-Forwarded-For", "browser-secret")
	req.Header.Set("X-Api-Key", "browser-secret")
	rec := httptest.NewRecorder()

	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204 even when upstream fails", rec.Code)
	}
	got := upstream.last()
	if got.method != http.MethodPost || got.path != "/api/csp-report" {
		t.Fatalf("upstream request = %s %s, want POST /api/csp-report", got.method, got.path)
	}
	for _, name := range []string{"Authorization", "Cookie", "Forwarded", "X-Forwarded-For", "X-Api-Key"} {
		if values := got.header.Values(name); len(values) != 0 {
			t.Errorf("upstream %s = %q, want no client credentials", name, values)
		}
	}
	if !strings.Contains(got.body, "effective-directive") {
		t.Errorf("upstream body = %q, want the CSP report", got.body)
	}
}

func TestCSPReportRejectsOtherMethods(t *testing.T) {
	handler, _ := newCSPRouter(t, http.StatusNoContent)
	for _, method := range []string{http.MethodGet, http.MethodPut, http.MethodDelete} {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(method, "/api/csp-report", nil))
		if rec.Code != http.StatusMethodNotAllowed {
			t.Errorf("%s status = %d, want 405", method, rec.Code)
		}
	}
}

func TestCSPReportRejectsOversizedBody(t *testing.T) {
	handler, upstream := newCSPRouter(t, http.StatusNoContent)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/csp-report", bytes.NewReader(make([]byte, 8193))))
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("status = %d, want 413", rec.Code)
	}
	if got := upstream.last(); got.method != "" {
		t.Fatalf("oversized body reached upstream: %+v", got)
	}
}

func TestCSPReportDoesNotReplayRedirects(t *testing.T) {
	for _, status := range []int{http.StatusTemporaryRedirect, http.StatusPermanentRedirect} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			target := &cspUpstream{status: http.StatusNoContent}
			targetServer := httptest.NewServer(target)
			t.Cleanup(targetServer.Close)
			redirectServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Location", targetServer.URL+"/stolen-report")
				w.WriteHeader(status)
			}))
			t.Cleanup(redirectServer.Close)
			handler := New(config.Config{APIUpstream: redirectServer.URL}, Deps{})
			rec := httptest.NewRecorder()

			handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/csp-report", strings.NewReader(`{"secret":"report"}`)))

			if rec.Code != http.StatusNoContent {
				t.Fatalf("status = %d, want 204", rec.Code)
			}
			if got := target.last(); got.method != "" {
				t.Fatalf("redirect replayed report cross-origin: %+v", got)
			}
		})
	}
}

func TestCSPReportLimiterFailsClosedAtCapacity(t *testing.T) {
	limiter := newCSPReportLimiter()
	now := time.Now()
	limiter.now = func() time.Time { return now }
	for i := 0; i < 10_000; i++ {
		limiter.buckets[fmt.Sprintf("203.0.113.%d", i)] = cspReportBucket{tokens: 0, updated: now}
	}

	if limiter.allow("203.0.113.0") {
		t.Fatal("capacity reset refilled an existing depleted bucket")
	}
	if limiter.allow("198.51.100.1") {
		t.Fatal("capacity reset admitted a new IP")
	}

	// Expired, fully-refillable entries can be evicted without reviving any
	// live allowance. Only that eviction should make room for a new client.
	limiter.buckets["203.0.113.9999"] = cspReportBucket{tokens: 0, updated: now.Add(-31 * time.Second)}
	if !limiter.allow("198.51.100.1") {
		t.Fatal("new IP was refused after an expired bucket became evictable")
	}
}

func TestCSPReportRateLimitsPerClientIP(t *testing.T) {
	handler, _ := newCSPRouter(t, http.StatusNoContent)
	var last int
	for i := 0; i < 40; i++ {
		req := httptest.NewRequest(http.MethodPost, "/api/csp-report", strings.NewReader(`{}`))
		req.RemoteAddr = "203.0.113.25:12345"
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		last = rec.Code
		if last == http.StatusTooManyRequests {
			break
		}
	}
	if last != http.StatusTooManyRequests {
		t.Fatalf("last status = %d, want 429", last)
	}
}
