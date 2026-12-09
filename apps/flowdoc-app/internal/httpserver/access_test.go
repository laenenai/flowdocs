package httpserver

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/appdb"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/flowdoc"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/proxy"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/session"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/token"
)

const accessTestDocumentID = "123e4567-e89b-42d3-a456-426614174000"

type accessFixture struct {
	sessions *session.MemoryStore
	session  session.Session
}

func newAccessFixture(t *testing.T) *accessFixture {
	t.Helper()
	sessions := session.NewMemoryStore(8 * time.Hour)
	created, err := sessions.Create(session.Session{Identity: token.Identity{
		ID: "user-1", Name: "Ada Lovelace", Email: "ada@example.com",
	}})
	if err != nil {
		t.Fatalf("sessions.Create error = %v, want nil", err)
	}
	return &accessFixture{sessions: sessions, session: created}
}

func (f *accessFixture) request(cookieID string, withCookie bool) *http.Request {
	r := httptest.NewRequest(http.MethodGet, "/bff/documents/"+accessTestDocumentID+"/members", nil)
	if withCookie {
		r.AddCookie(&http.Cookie{Name: defaultSessionCookieName, Value: cookieID})
	}
	return r
}

type accessChecker struct {
	err      error
	calls    int
	gotToken string
	gotDoc   string
}

func (c *accessChecker) Metadata(_ context.Context, apiToken, documentID string) (flowdoc.TreeMetadata, error) {
	c.calls++
	c.gotToken = apiToken
	c.gotDoc = documentID
	if c.err != nil {
		return flowdoc.TreeMetadata{}, c.err
	}
	return flowdoc.TreeMetadata{ID: documentID, Kind: "tree"}, nil
}

var _ flowdoc.TreeMetadataChecker = (*accessChecker)(nil)

func TestSessionReader(t *testing.T) {
	for _, tc := range []struct {
		name       string
		cookieID   string
		withCookie bool
		expired    bool
		wantError  bool
	}{
		{name: "missing cookie", wantError: true},
		{name: "unknown session", cookieID: "unknown", withCookie: true, wantError: true},
		{name: "expired session", withCookie: true, expired: true, wantError: true},
		{name: "live session", withCookie: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newAccessFixture(t)
			cookieID := tc.cookieID
			if tc.withCookie && cookieID == "" {
				cookieID = f.session.ID
			}
			now := time.Now
			if tc.expired {
				now = func() time.Time { return f.session.ExpiresAt }
			}

			got, err := newSessionReader(f.sessions, "", now).read(f.request(cookieID, tc.withCookie))

			if tc.wantError {
				if !errors.Is(err, errAccessUnauthenticated) {
					t.Fatalf("error = %v, want errAccessUnauthenticated", err)
				}
				return
			}
			if err != nil {
				t.Fatalf("read error = %v, want nil", err)
			}
			if got.ID != f.session.ID || got.Identity.Name != "Ada Lovelace" {
				t.Errorf("session = %+v, want the stored session", got)
			}
		})
	}
}

func TestDocumentAccessRejectsMissingUnknownAndExpiredSessions(t *testing.T) {
	for _, tc := range []struct {
		name       string
		cookieID   string
		withCookie bool
		expired    bool
	}{
		{name: "missing cookie"},
		{name: "unknown session", cookieID: "unknown", withCookie: true},
		{name: "expired session", withCookie: true, expired: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newAccessFixture(t)
			cookieID := tc.cookieID
			if tc.withCookie && cookieID == "" {
				cookieID = f.session.ID
			}
			now := time.Now
			if tc.expired {
				now = func() time.Time { return f.session.ExpiresAt }
			}
			tokenCalls := 0
			tokens := func(context.Context, *http.Request) (string, error) {
				tokenCalls++
				return "api-token", nil
			}
			checker := &accessChecker{}
			access := newDocumentAccess(f.sessions, tokens, checker, "", now)

			_, err := access.requireRead(context.Background(), f.request(cookieID, tc.withCookie), accessTestDocumentID)

			if !errors.Is(err, errAccessUnauthenticated) {
				t.Errorf("error = %v, want errAccessUnauthenticated", err)
			}
			if tokenCalls != 0 || checker.calls != 0 {
				t.Errorf("token/checker calls = %d/%d, want 0/0", tokenCalls, checker.calls)
			}
		})
	}
}

func TestDocumentAccessMapsTokenAndCheckerFailures(t *testing.T) {
	for _, tc := range []struct {
		name      string
		tokenErr  error
		checkErr  error
		wantError error
	}{
		{name: "unauthenticated token source", tokenErr: proxy.ErrUnauthenticated, wantError: errAccessUnauthenticated},
		{name: "other token source failure", tokenErr: errors.New("signing failed"), wantError: errAccessUnavailable},
		{name: "document not found", checkErr: flowdoc.ErrNotFound, wantError: errDocumentNotFound},
		{name: "document forbidden", checkErr: flowdoc.ErrForbidden, wantError: errDocumentForbidden},
		{name: "other checker failure", checkErr: errors.New("upstream unavailable"), wantError: errAccessUnavailable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newAccessFixture(t)
			tokens := func(context.Context, *http.Request) (string, error) {
				return "api-token", tc.tokenErr
			}
			checker := &accessChecker{err: tc.checkErr}
			access := newDocumentAccess(f.sessions, tokens, checker, "", time.Now)

			_, err := access.requireRead(context.Background(), f.request(f.session.ID, true), accessTestDocumentID)

			if !errors.Is(err, tc.wantError) {
				t.Errorf("error = %v, want %v", err, tc.wantError)
			}
			wantChecks := 1
			if tc.tokenErr != nil {
				wantChecks = 0
			}
			if checker.calls != wantChecks {
				t.Errorf("checker calls = %d, want %d", checker.calls, wantChecks)
			}
		})
	}
}

func TestDocumentAccessReturnsSessionAfterSuccessfulCheck(t *testing.T) {
	f := newAccessFixture(t)
	tokens := func(context.Context, *http.Request) (string, error) { return "api-token", nil }
	checker := &accessChecker{}
	access := newDocumentAccess(f.sessions, tokens, checker, "", time.Now)

	got, err := access.requireRead(context.Background(), f.request(f.session.ID, true), accessTestDocumentID)

	if err != nil {
		t.Fatalf("requireRead error = %v, want nil", err)
	}
	if got.ID != f.session.ID || got.Identity.Email != "ada@example.com" {
		t.Errorf("session = %+v, want the live session", got)
	}
	if checker.gotToken != "api-token" || checker.gotDoc != accessTestDocumentID {
		t.Errorf("checker received token/document = %q/%q, want api-token/%q", checker.gotToken, checker.gotDoc, accessTestDocumentID)
	}
}

func TestPersonFromSession(t *testing.T) {
	for _, tc := range []struct {
		name     string
		identity token.Identity
		want     appdb.Person
	}{
		{
			name:     "normalized email and display name",
			identity: token.Identity{ID: "user-1", Name: "Ada Lovelace", Email: "  ADA@Example.COM "},
			want:     appdb.Person{ID: "ada@example.com", Label: "Ada Lovelace"},
		},
		{
			name:     "identity id and label fallbacks",
			identity: token.Identity{ID: "user-1"},
			want:     appdb.Person{ID: "user-1", Label: "user-1"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := personFromSession(session.Session{Identity: tc.identity}); got != tc.want {
				t.Errorf("personFromSession = %+v, want %+v", got, tc.want)
			}
		})
	}
}
