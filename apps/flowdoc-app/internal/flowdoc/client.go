// Package flowdoc talks to the existing FlowDoc Node API from the Go BFF.
// v1 owns exactly one question: does the API accept a given token as read
// access to a given document? The collaboration-token endpoint asks it
// before handing a token to the SPA, so the BFF never mints a token for
// a document its own API would refuse.
package flowdoc

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"
)

// ErrNotFound answers that the API knows no document with the given ID.
// The collaboration endpoint maps it to 404. It is deliberately distinct
// from session.ErrNotFound and auth.ErrNotFound: a caller holding more
// than one of them can tell which lookup failed without matching error
// strings.
var ErrNotFound = errors.New("flowdoc: document not found")

// ErrForbidden answers that the API refuses the token for the document:
// unknown or expired credentials, or a scope that may not read it. The
// collaboration endpoint maps it to 403.
var ErrForbidden = errors.New("flowdoc: document not readable with this token")

// requestTimeout bounds one document check, so a hung API cannot hang
// the browser's collaboration-token request (and with it the editor).
const requestTimeout = 5 * time.Second

// maxDrainBytes caps how much of a response body is read before the
// connection is closed: enough for the API's small JSON answers, never
// enough for a hostile upstream to pin the BFF with an endless body.
const maxDrainBytes = 8 << 10

// documentIDRegexp mirrors the UUID pattern the Node API validates
// document IDs with (case-insensitively): the 8-4-4-4-12 hex layout with
// an RFC 4122 version in [1-5] and variant in [89ab]. Duplicating the
// pattern here — instead of sending the request and reading the API's
// 400 — keeps malformed IDs from ever leaving the BFF.
var documentIDRegexp = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

// ValidDocumentID reports whether documentID is the UUID shape the
// FlowDoc API accepts in a document path. The BFF validates before any
// upstream request, so a malformed ID is answered locally and the API
// never sees it.
func ValidDocumentID(documentID string) bool {
	return documentIDRegexp.MatchString(documentID)
}

// DocumentChecker answers whether the FlowDoc API accepts token as read
// access to documentID. Check returns nil when it does, ErrNotFound when
// the API answers 404, ErrForbidden when it answers 401 or 403, and a
// descriptive error for every other failure. The narrow interface keeps
// the collaboration endpoint testable against a fake with no network.
type DocumentChecker interface {
	Check(ctx context.Context, token, documentID string) error
}

// errInvalidDocumentID answers a Check for a malformed document ID. It
// is neither ErrNotFound nor ErrForbidden: those describe the API's
// verdict, and a malformed ID never reaches the API to be judged.
var errInvalidDocumentID = errors.New("flowdoc: document id must be a UUID")

// APIClient is the production DocumentChecker: it asks the existing Node
// API's document endpoint. One instance serves every request; it holds
// no per-request state.
type APIClient struct {
	baseURL    string
	httpClient *http.Client
}

// Compile-time proof that the API client satisfies the interface the
// collaboration endpoint depends on.
var _ DocumentChecker = (*APIClient)(nil)

// NewAPIClient returns a client for the FlowDoc API at baseURL. A nil
// httpClient is replaced with one whose requests time out after five
// seconds; a caller that passes its own client owns its timeout.
func NewAPIClient(baseURL string, httpClient *http.Client) *APIClient {
	if httpClient == nil {
		httpClient = &http.Client{Timeout: requestTimeout}
	}
	return &APIClient{
		// Trailing slashes are trimmed so API_UPSTREAM may be configured
		// with or without one; the path is always joined with exactly a
		// single slash.
		baseURL:    strings.TrimRight(baseURL, "/"),
		httpClient: httpClient,
	}
}

// Check asks the API's document endpoint whether token may read
// documentID: GET {baseURL}/api/documents/{id} with the token as a
// bearer credential. The document ID is validated first, so the API
// never sees a malformed one. A 2xx answer means readable — the body is
// irrelevant, only the status carries the verdict; 404 maps to
// ErrNotFound; 401 and 403 to ErrForbidden; any other status becomes a
// descriptive error, because the caller cannot act on a verdict that
// means neither "missing" nor "refused". Tokens never appear in
// returned errors: they live in the Authorization header, and header
// values are not echoed.
func (c *APIClient) Check(ctx context.Context, token, documentID string) error {
	if !ValidDocumentID(documentID) {
		return errInvalidDocumentID
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/api/documents/"+documentID, nil)
	if err != nil {
		return fmt.Errorf("flowdoc: build document check: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("flowdoc: document check: %w", err)
	}
	defer resp.Body.Close()
	// The body is drained, bounded, so the connection can be reused;
	// the verdict is the status alone.
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxDrainBytes))
	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
		return nil
	case resp.StatusCode == http.StatusNotFound:
		return ErrNotFound
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		return ErrForbidden
	default:
		return fmt.Errorf("flowdoc: document check returned status %d", resp.StatusCode)
	}
}
