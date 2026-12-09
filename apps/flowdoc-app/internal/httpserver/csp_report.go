// Unauthenticated, credential-free forwarding for browser CSP violation
// reports. Reports bypass the session proxy because browsers do not attach
// application credentials to report-uri uploads.
package httpserver

import (
	"bytes"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	cspReportBodyLimit = 8 * 1024
	cspReportCapacity  = 30.0
	cspReportRefill    = 1.0
)

type cspReportBucket struct {
	tokens  float64
	updated time.Time
}

type cspReportLimiter struct {
	mu      sync.Mutex
	buckets map[string]cspReportBucket
	now     func() time.Time
}

func newCSPReportLimiter() *cspReportLimiter {
	return &cspReportLimiter{buckets: make(map[string]cspReportBucket), now: time.Now}
}

func (l *cspReportLimiter) allow(clientIP string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	bucket, existing := l.buckets[clientIP]
	if !existing {
		if len(l.buckets) >= 10_000 {
			// Evict only entries whose tokens have had time to refill completely:
			// removing those cannot change a future allow/deny decision. Never
			// reset live buckets, and fail closed when no entry is expired.
			for ip, candidate := range l.buckets {
				if now.Sub(candidate.updated).Seconds()*cspReportRefill >= cspReportCapacity {
					delete(l.buckets, ip)
				}
			}
			if len(l.buckets) >= 10_000 {
				return false
			}
		}
		bucket = cspReportBucket{tokens: cspReportCapacity, updated: now}
	}
	elapsed := now.Sub(bucket.updated).Seconds()
	if elapsed > 0 {
		bucket.tokens += elapsed * cspReportRefill
		if bucket.tokens > cspReportCapacity {
			bucket.tokens = cspReportCapacity
		}
	}
	bucket.updated = now
	if bucket.tokens < 1 {
		l.buckets[clientIP] = bucket
		return false
	}
	bucket.tokens--
	l.buckets[clientIP] = bucket
	return true
}

func cspClientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil {
		return host
	}
	if r.RemoteAddr == "" {
		return "unknown"
	}
	return r.RemoteAddr
}

func sanitizedCSPLog() {
	log.Printf("at=%s event=pdf_csp_report", time.Now().UTC().Format(time.RFC3339Nano))
}

func newCSPReportHandler(apiUpstream string) http.Handler {
	limiter := newCSPReportLimiter()
	client := &http.Client{
		Timeout: 5 * time.Second,
		// A redirected report must never be replayed to another origin.
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	upstreamURL := strings.TrimRight(apiUpstream, "/") + "/api/csp-report"
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if !limiter.allow(cspClientIP(r)) {
			w.Header().Set("Retry-After", "1")
			http.Error(w, "too many requests", http.StatusTooManyRequests)
			return
		}

		r.Body = http.MaxBytesReader(w, r.Body, cspReportBodyLimit)
		body, err := io.ReadAll(r.Body)
		if err != nil {
			var tooLarge *http.MaxBytesError
			if errors.As(err, &tooLarge) {
				http.Error(w, "CSP report exceeds 8 KiB", http.StatusRequestEntityTooLarge)
				return
			}
			http.Error(w, "could not read CSP report", http.StatusBadRequest)
			return
		}

		// Construct a fresh request rather than cloning the browser request:
		// no Cookie, Authorization, Forwarded, API key, or BFF-minted token can
		// cross this boundary. Only a fixed media type is set upstream.
		req, err := http.NewRequestWithContext(r.Context(), http.MethodPost, upstreamURL, bytes.NewReader(body))
		if err == nil {
			req.Header.Set("Content-Type", "application/csp-report")
			var response *http.Response
			response, err = client.Do(req)
			if response != nil {
				_, _ = io.Copy(io.Discard, response.Body)
				_ = response.Body.Close()
			}
		}
		// Upstream failures and response statuses are deliberately invisible to
		// the browser. A CSP report is fire-and-forget telemetry, not a login or
		// document operation. Never log the upstream URL, error, or report body.
		sanitizedCSPLog()
		w.WriteHeader(http.StatusNoContent)
	})
}
