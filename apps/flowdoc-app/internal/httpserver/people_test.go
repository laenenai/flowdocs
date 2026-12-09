package httpserver

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/appdb"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/session"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/token"
)

type handlerSessionStore struct {
	sess session.Session
}

func (s handlerSessionStore) Create(session.Session) (session.Session, error) {
	return session.Session{}, errors.New("unexpected session Create")
}

func (s handlerSessionStore) Get(id string) (session.Session, error) {
	if id != s.sess.ID {
		return session.Session{}, session.ErrNotFound
	}
	return s.sess, nil
}

func (s handlerSessionStore) Update(session.Session) error {
	return errors.New("unexpected session Update")
}

func (s handlerSessionStore) Delete(string) error { return errors.New("unexpected session Delete") }

var _ session.Store = handlerSessionStore{}

type peopleCommandStore struct {
	searchResult []appdb.Person
	searchErr    error
	searchCalls  int
	searchQuery  string
	searchLimit  int32

	commandsResult []appdb.Command
	commandsErr    error
	commandsCalls  int
}

func (s *peopleCommandStore) SearchPeople(_ context.Context, query string, limit int32) ([]appdb.Person, error) {
	s.searchCalls++
	s.searchQuery = query
	s.searchLimit = limit
	return s.searchResult, s.searchErr
}

func (s *peopleCommandStore) ListCommands(context.Context) ([]appdb.Command, error) {
	s.commandsCalls++
	return s.commandsResult, s.commandsErr
}

func (*peopleCommandStore) BootstrapMembership(context.Context, string, appdb.Person) ([]appdb.Member, bool, error) {
	return nil, false, errors.New("unexpected BootstrapMembership")
}

func (*peopleCommandStore) ListMembers(context.Context, string) ([]appdb.Member, error) {
	return nil, errors.New("unexpected ListMembers")
}

func (*peopleCommandStore) GetMemberRole(context.Context, string, string) (string, bool, error) {
	return "", false, errors.New("unexpected GetMemberRole")
}

func (*peopleCommandStore) SearchMembers(context.Context, string, string, int32) ([]appdb.Person, error) {
	return nil, errors.New("unexpected SearchMembers")
}

func (*peopleCommandStore) AddMember(context.Context, string, string, string) (appdb.Member, error) {
	return appdb.Member{}, errors.New("unexpected AddMember")
}

func (*peopleCommandStore) RemoveMember(context.Context, string, string, string) error {
	return errors.New("unexpected RemoveMember")
}

func (*peopleCommandStore) UpsertPerson(context.Context, appdb.Person) (appdb.Person, error) {
	return appdb.Person{}, errors.New("unexpected UpsertPerson")
}

var _ appdb.Store = (*peopleCommandStore)(nil)

type bffHandlerFixture struct {
	now      time.Time
	sessions session.Store
	store    *peopleCommandStore
}

func newBFFHandlerFixture(now time.Time) *bffHandlerFixture {
	return &bffHandlerFixture{
		now: now,
		sessions: handlerSessionStore{sess: session.Session{
			ID:        "session-1",
			Identity:  token.Identity{ID: "user-1", Name: "Ada Lovelace", Email: "ada@example.com"},
			ExpiresAt: now.Add(time.Hour),
		}},
		store: &peopleCommandStore{},
	}
}

func (f *bffHandlerFixture) request(method, target string, withSession bool) *http.Request {
	r := httptest.NewRequest(method, target, nil)
	if withSession {
		r.AddCookie(&http.Cookie{Name: defaultSessionCookieName, Value: "session-1"})
	}
	return r
}

func (f *bffHandlerFixture) clock() time.Time { return f.now }

func assertJSONError(t *testing.T, rec *httptest.ResponseRecorder, wantStatus int) {
	t.Helper()
	if rec.Code != wantStatus {
		t.Fatalf("status = %d, want %d; body = %q", rec.Code, wantStatus, rec.Body.String())
	}
	if got := rec.Header().Get("Content-Type"); got != "application/json" {
		t.Errorf("Content-Type = %q, want application/json", got)
	}
	var body struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode error response = %v, want nil; body = %q", err, rec.Body.String())
	}
	if body.Error == "" {
		t.Errorf("error response = %q, want a non-empty error field", rec.Body.String())
	}
}

func TestPeopleRequiresLiveSession(t *testing.T) {
	f := newBFFHandlerFixture(time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC))
	handler := NewPeopleHandler(f.sessions, "", f.store, f.clock)
	rec := httptest.NewRecorder()

	handler.ServeHTTP(rec, f.request(http.MethodGet, "/bff/people", false))

	assertJSONError(t, rec, http.StatusUnauthorized)
	if f.store.searchCalls != 0 {
		t.Errorf("SearchPeople calls = %d, want 0", f.store.searchCalls)
	}
}

func TestPeopleSearchesTrimmedQueryWithLimit(t *testing.T) {
	f := newBFFHandlerFixture(time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC))
	f.store.searchResult = []appdb.Person{{ID: "ada@flowdoc.local", Label: "Ada Lovelace", Detail: "Legal"}}
	handler := NewPeopleHandler(f.sessions, "", f.store, f.clock)
	rec := httptest.NewRecorder()

	handler.ServeHTTP(rec, f.request(http.MethodGet, "/bff/people?q=+ada+", true))

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %q", rec.Code, rec.Body.String())
	}
	wantBody := `{"people":[{"id":"ada@flowdoc.local","label":"Ada Lovelace","detail":"Legal"}]}`
	if got := rec.Body.String(); got != wantBody {
		t.Errorf("body = %q, want %q", got, wantBody)
	}
	if f.store.searchQuery != "ada" || f.store.searchLimit != 20 {
		t.Errorf("SearchPeople query/limit = %q/%d, want ada/20", f.store.searchQuery, f.store.searchLimit)
	}
}

func TestPeopleQueryLengthLimit(t *testing.T) {
	for _, tc := range []struct {
		name       string
		length     int
		wantStatus int
		wantCalls  int
	}{
		{name: "one hundred characters", length: 100, wantStatus: http.StatusOK, wantCalls: 1},
		{name: "over one hundred characters", length: 101, wantStatus: http.StatusBadRequest, wantCalls: 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newBFFHandlerFixture(time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC))
			handler := NewPeopleHandler(f.sessions, "", f.store, f.clock)
			query := strings.Repeat("界", tc.length)
			rec := httptest.NewRecorder()

			handler.ServeHTTP(rec, f.request(http.MethodGet, "/bff/people?q="+url.QueryEscape(query), true))

			if tc.wantStatus != http.StatusOK {
				assertJSONError(t, rec, tc.wantStatus)
			} else if rec.Code != http.StatusOK {
				t.Fatalf("status = %d, want 200; body = %q", rec.Code, rec.Body.String())
			}
			if f.store.searchCalls != tc.wantCalls {
				t.Errorf("SearchPeople calls = %d, want %d", f.store.searchCalls, tc.wantCalls)
			}
			if tc.wantCalls == 1 && f.store.searchQuery != query {
				t.Errorf("SearchPeople query does not match the 100-character input")
			}
		})
	}
}

func TestPeopleStoreFailureIsBadGateway(t *testing.T) {
	f := newBFFHandlerFixture(time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC))
	f.store.searchErr = errors.New("database unavailable")
	handler := NewPeopleHandler(f.sessions, "", f.store, f.clock)
	rec := httptest.NewRecorder()

	handler.ServeHTTP(rec, f.request(http.MethodGet, "/bff/people", true))

	assertJSONError(t, rec, http.StatusBadGateway)
}

func TestPeopleNilStoreIsUnavailable(t *testing.T) {
	f := newBFFHandlerFixture(time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC))
	handler := NewPeopleHandler(f.sessions, "", nil, f.clock)
	rec := httptest.NewRecorder()

	handler.ServeHTTP(rec, f.request(http.MethodGet, "/bff/people", true))

	assertJSONError(t, rec, http.StatusServiceUnavailable)
}

func TestPeopleRequiresGet(t *testing.T) {
	f := newBFFHandlerFixture(time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC))
	handler := NewPeopleHandler(f.sessions, "", f.store, f.clock)
	rec := httptest.NewRecorder()

	handler.ServeHTTP(rec, f.request(http.MethodPost, "/bff/people", true))

	assertJSONError(t, rec, http.StatusMethodNotAllowed)
	if got := rec.Header().Get("Allow"); got != http.MethodGet {
		t.Errorf("Allow = %q, want GET", got)
	}
	if f.store.searchCalls != 0 {
		t.Errorf("SearchPeople calls = %d, want 0", f.store.searchCalls)
	}
}
