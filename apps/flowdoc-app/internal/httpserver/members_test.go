package httpserver

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/appdb"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/flowdoc"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/proxy"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/session"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/token"
)

var membersTestAddedAt = time.Date(2026, 12, 9, 9, 0, 0, 0, time.UTC)

type membersStore struct {
	membersResult  []appdb.Member
	bootstrapOwner bool
	peopleResult   []appdb.Person
	memberResult   appdb.Member
	role           string
	rolePresent    bool
	bootstrapErr   error
	listErr        error
	roleErr        error
	searchErr      error
	addErr         error
	removeErr      error

	bootstrapCalls int
	listCalls      int
	roleCalls      int
	searchCalls    int
	addCalls       int
	removeCalls    int
	gotDocumentID  string
	gotCaller      appdb.Person
	gotCallerID    string
	gotPersonID    string
	gotRoleDocID   string
	gotRolePerson  string
	gotSearchDocID string
	gotQuery       string
	gotLimit       int32
}

func (s *membersStore) BootstrapMembership(_ context.Context, documentID string, caller appdb.Person) ([]appdb.Member, bool, error) {
	s.bootstrapCalls++
	s.gotDocumentID = documentID
	s.gotCaller = caller
	return s.membersResult, s.bootstrapOwner, s.bootstrapErr
}

func (s *membersStore) ListMembers(_ context.Context, documentID string) ([]appdb.Member, error) {
	s.listCalls++
	s.gotDocumentID = documentID
	return s.membersResult, s.listErr
}

func (s *membersStore) GetMemberRole(_ context.Context, documentID, personID string) (string, bool, error) {
	s.roleCalls++
	s.gotRoleDocID = documentID
	s.gotRolePerson = personID
	return s.role, s.rolePresent, s.roleErr
}

func (s *membersStore) SearchMembers(_ context.Context, documentID, query string, limit int32) ([]appdb.Person, error) {
	s.searchCalls++
	s.gotSearchDocID = documentID
	s.gotQuery = query
	s.gotLimit = limit
	return s.peopleResult, s.searchErr
}

func (s *membersStore) AddMember(_ context.Context, documentID, callerID, personID string) (appdb.Member, error) {
	s.addCalls++
	s.gotDocumentID = documentID
	s.gotCallerID = callerID
	s.gotPersonID = personID
	return s.memberResult, s.addErr
}

func (s *membersStore) RemoveMember(_ context.Context, documentID, callerID, personID string) error {
	s.removeCalls++
	s.gotDocumentID = documentID
	s.gotCallerID = callerID
	s.gotPersonID = personID
	return s.removeErr
}

func (*membersStore) SearchPeople(context.Context, string, int32) ([]appdb.Person, error) {
	return nil, errors.New("unexpected SearchPeople")
}

func (*membersStore) ListCommands(context.Context) ([]appdb.Command, error) {
	return nil, errors.New("unexpected ListCommands")
}

func (*membersStore) UpsertPerson(context.Context, appdb.Person) (appdb.Person, error) {
	return appdb.Person{}, errors.New("unexpected UpsertPerson")
}

func (s *membersStore) totalCalls() int {
	return s.bootstrapCalls + s.listCalls + s.roleCalls + s.searchCalls + s.addCalls + s.removeCalls
}

var _ appdb.Store = (*membersStore)(nil)

type membersSessionStore struct {
	handlerSessionStore
	getCalls int
}

func (s *membersSessionStore) Get(id string) (session.Session, error) {
	s.getCalls++
	return s.handlerSessionStore.Get(id)
}

var _ session.Store = (*membersSessionStore)(nil)

type membersFixture struct {
	now        time.Time
	sessions   *membersSessionStore
	store      *membersStore
	checker    *accessChecker
	access     documentAccess
	tokenErr   error
	tokenCalls int
}

func newMembersFixture() *membersFixture {
	now := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	f := &membersFixture{
		now: now,
		sessions: &membersSessionStore{handlerSessionStore: handlerSessionStore{sess: session.Session{
			ID:        "session-1",
			Identity:  token.Identity{ID: "user-1", Name: "Ada Lovelace", Email: " ADA@Example.COM "},
			ExpiresAt: now.Add(time.Hour),
		}}},
		store:   &membersStore{},
		checker: &accessChecker{},
	}
	f.access = newDocumentAccess(f.sessions, func(context.Context, *http.Request) (string, error) {
		f.tokenCalls++
		return "api-token", f.tokenErr
	}, f.checker, "", f.clock)
	return f
}

func (f *membersFixture) clock() time.Time { return f.now }

type membersRoute struct {
	name      string
	method    string
	target    string
	personID  string
	body      string
	serve     func(*membersHandler, http.ResponseWriter, *http.Request)
	wrongVerb string
}

var membersTestRoutes = []membersRoute{
	{
		name: "bootstrap", method: http.MethodPost,
		target: "/bff/documents/" + accessTestDocumentID + "/members/bootstrap",
		serve:  (*membersHandler).Bootstrap, wrongVerb: http.MethodGet,
	},
	{
		name: "list", method: http.MethodGet,
		target: "/bff/documents/" + accessTestDocumentID + "/members",
		serve:  (*membersHandler).List, wrongVerb: http.MethodPost,
	},
	{
		name: "add", method: http.MethodPost,
		target: "/bff/documents/" + accessTestDocumentID + "/members",
		body:   `{"personId":"grace@example.com"}`,
		serve:  (*membersHandler).Add, wrongVerb: http.MethodGet,
	},
	{
		name: "remove", method: http.MethodDelete,
		target:   "/bff/documents/" + accessTestDocumentID + "/members/grace@example.com",
		personID: "grace@example.com",
		serve:    (*membersHandler).Remove, wrongVerb: http.MethodGet,
	},
	{
		name: "mentions", method: http.MethodGet,
		target: "/bff/documents/" + accessTestDocumentID + "/mentions?q=ada",
		serve:  (*membersHandler).Mentions, wrongVerb: http.MethodPost,
	},
}

func (f *membersFixture) request(route membersRoute, method, documentID, body string) *http.Request {
	r := httptest.NewRequest(method, route.target, strings.NewReader(body))
	r.SetPathValue("id", documentID)
	r.SetPathValue("personId", route.personID)
	r.AddCookie(&http.Cookie{Name: defaultSessionCookieName, Value: "session-1"})
	return r
}

func (f *membersFixture) handler() *membersHandler {
	return NewMembersHandler(f.access, f.store)
}

func TestMembersBootstrapReturnsMembersAndCaller(t *testing.T) {
	f := newMembersFixture()
	f.store.membersResult = []appdb.Member{{
		PersonID: "ada@example.com", Label: "Ada Lovelace", Detail: "Legal",
		Role: "owner", AddedAt: membersTestAddedAt,
	}}
	f.store.bootstrapOwner = true
	route := membersTestRoutes[0]
	rec := httptest.NewRecorder()

	route.serve(f.handler(), rec, f.request(route, route.method, accessTestDocumentID, route.body))

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %q", rec.Code, rec.Body.String())
	}
	wantBody := `{"members":[{"personId":"ada@example.com","label":"Ada Lovelace","detail":"Legal","role":"owner","addedAt":"2026-12-09T09:00:00Z"}],"canManage":true}`
	if got := rec.Body.String(); got != wantBody {
		t.Errorf("body = %q, want %q", got, wantBody)
	}
	if f.store.bootstrapCalls != 1 || f.store.gotDocumentID != accessTestDocumentID {
		t.Errorf("BootstrapMembership calls/document = %d/%q, want 1/%q", f.store.bootstrapCalls, f.store.gotDocumentID, accessTestDocumentID)
	}
	wantCaller := appdb.Person{ID: "ada@example.com", Label: "Ada Lovelace"}
	if f.store.gotCaller != wantCaller {
		t.Errorf("BootstrapMembership caller = %+v, want %+v", f.store.gotCaller, wantCaller)
	}
}

func TestMembersListComputesCanManageFromCallerRole(t *testing.T) {
	for _, tc := range []struct {
		name        string
		role        string
		rolePresent bool
		canManage   bool
	}{
		{name: "owner", role: "owner", rolePresent: true, canManage: true},
		{name: "member", role: "member", rolePresent: true},
		{name: "not a member", rolePresent: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newMembersFixture()
			f.store.membersResult = []appdb.Member{{
				PersonID: "ada@example.com", Label: "Ada Lovelace", Detail: "Legal",
				Role: "owner", AddedAt: membersTestAddedAt,
			}}
			f.store.role = tc.role
			f.store.rolePresent = tc.rolePresent
			route := membersTestRoutes[1]
			rec := httptest.NewRecorder()

			route.serve(f.handler(), rec, f.request(route, route.method, accessTestDocumentID, route.body))

			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d, want 200; body = %q", rec.Code, rec.Body.String())
			}
			wantBody := fmt.Sprintf(`{"members":[{"personId":"ada@example.com","label":"Ada Lovelace","detail":"Legal","role":"owner","addedAt":"2026-12-09T09:00:00Z"}],"canManage":%t}`, tc.canManage)
			if got := rec.Body.String(); got != wantBody {
				t.Errorf("body = %q, want %q", got, wantBody)
			}
			if f.store.listCalls != 1 || f.store.roleCalls != 1 {
				t.Errorf("ListMembers/GetMemberRole calls = %d/%d, want 1/1", f.store.listCalls, f.store.roleCalls)
			}
			if f.store.gotDocumentID != accessTestDocumentID || f.store.gotRoleDocID != accessTestDocumentID || f.store.gotRolePerson != "ada@example.com" {
				t.Errorf("store arguments = list %q, role %q/%q; want normalized caller and document", f.store.gotDocumentID, f.store.gotRoleDocID, f.store.gotRolePerson)
			}
		})
	}
}

func TestMembersMentionsRequiresMembership(t *testing.T) {
	f := newMembersFixture()
	f.store.rolePresent = false
	route := membersTestRoutes[4]
	rec := httptest.NewRecorder()

	route.serve(f.handler(), rec, f.request(route, route.method, accessTestDocumentID, route.body))

	if rec.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want 403; body = %q", rec.Code, rec.Body.String())
	}
	if got, want := rec.Body.String(), `{"error":"NotAMember"}`; got != want {
		t.Errorf("body = %q, want %q", got, want)
	}
	if f.store.roleCalls != 1 || f.store.searchCalls != 0 {
		t.Errorf("GetMemberRole/SearchMembers calls = %d/%d, want 1/0", f.store.roleCalls, f.store.searchCalls)
	}
}

func TestMembersMentionsSearchesTrimmedQueryWithLimit(t *testing.T) {
	f := newMembersFixture()
	f.store.role = "member"
	f.store.rolePresent = true
	f.store.peopleResult = []appdb.Person{{ID: "ada@flowdoc.local", Label: "Ada Lovelace", Detail: "Legal"}}
	route := membersTestRoutes[4]
	route.target = "/bff/documents/" + accessTestDocumentID + "/mentions?q=+ada+"
	rec := httptest.NewRecorder()

	route.serve(f.handler(), rec, f.request(route, route.method, accessTestDocumentID, route.body))

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %q", rec.Code, rec.Body.String())
	}
	wantBody := `{"people":[{"id":"ada@flowdoc.local","label":"Ada Lovelace","detail":"Legal"}]}`
	if got := rec.Body.String(); got != wantBody {
		t.Errorf("body = %q, want %q", got, wantBody)
	}
	if f.store.searchCalls != 1 || f.store.gotSearchDocID != accessTestDocumentID || f.store.gotQuery != "ada" || f.store.gotLimit != 8 {
		t.Errorf("SearchMembers calls/doc/query/limit = %d/%q/%q/%d, want 1/%q/ada/8", f.store.searchCalls, f.store.gotSearchDocID, f.store.gotQuery, f.store.gotLimit, accessTestDocumentID)
	}
	if f.store.gotRoleDocID != accessTestDocumentID || f.store.gotRolePerson != "ada@example.com" {
		t.Errorf("GetMemberRole arguments = %q/%q, want document and normalized caller", f.store.gotRoleDocID, f.store.gotRolePerson)
	}
}

func TestMembersMentionsRejectsOverLongQuery(t *testing.T) {
	f := newMembersFixture()
	f.store.role = "member"
	f.store.rolePresent = true
	route := membersTestRoutes[4]
	route.target = "/bff/documents/" + accessTestDocumentID + "/mentions?q=" + strings.Repeat("a", 101)
	rec := httptest.NewRecorder()

	route.serve(f.handler(), rec, f.request(route, route.method, accessTestDocumentID, route.body))

	assertJSONError(t, rec, http.StatusBadRequest)
	if f.store.roleCalls != 1 || f.store.searchCalls != 0 {
		t.Errorf("GetMemberRole/SearchMembers calls = %d/%d, want 1/0", f.store.roleCalls, f.store.searchCalls)
	}
}

func TestMembersAddReturnsCreatedMember(t *testing.T) {
	f := newMembersFixture()
	f.store.memberResult = appdb.Member{
		PersonID: "grace@example.com", Label: "Grace Hopper", Detail: "Engineering",
		Role: "member", AddedAt: membersTestAddedAt,
	}
	route := membersTestRoutes[2]
	route.body = `{"personId":"  grace@example.com  "}`
	rec := httptest.NewRecorder()

	route.serve(f.handler(), rec, f.request(route, route.method, accessTestDocumentID, route.body))

	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201; body = %q", rec.Code, rec.Body.String())
	}
	wantBody := `{"member":{"personId":"grace@example.com","label":"Grace Hopper","detail":"Engineering","role":"member","addedAt":"2026-12-09T09:00:00Z"}}`
	if got := rec.Body.String(); got != wantBody {
		t.Errorf("body = %q, want %q", got, wantBody)
	}
	if got := rec.Header().Get("Content-Type"); got != "application/json" {
		t.Errorf("Content-Type = %q, want application/json", got)
	}
	if f.store.addCalls != 1 || f.store.gotDocumentID != accessTestDocumentID || f.store.gotCallerID != "ada@example.com" || f.store.gotPersonID != "grace@example.com" {
		t.Errorf("AddMember calls/doc/caller/person = %d/%q/%q/%q, want 1/%q/ada@example.com/grace@example.com", f.store.addCalls, f.store.gotDocumentID, f.store.gotCallerID, f.store.gotPersonID, accessTestDocumentID)
	}
}

func TestMembersAddRejectsMalformedOrEmptyInput(t *testing.T) {
	for _, tc := range []struct {
		name string
		body string
	}{
		{name: "empty body"},
		{name: "malformed JSON", body: `{"personId":`},
		{name: "missing person ID", body: `{}`},
		{name: "empty person ID", body: `{"personId":""}`},
		{name: "whitespace person ID", body: `{"personId":"   "}`},
		{name: "trailing JSON value", body: `{"personId":"grace@example.com"} {}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newMembersFixture()
			route := membersTestRoutes[2]
			rec := httptest.NewRecorder()

			route.serve(f.handler(), rec, f.request(route, route.method, accessTestDocumentID, tc.body))

			assertJSONError(t, rec, http.StatusBadRequest)
			if f.store.totalCalls() != 0 {
				t.Errorf("store calls = %d, want 0", f.store.totalCalls())
			}
		})
	}
}

func TestMembersAddRejectsOversizedBody(t *testing.T) {
	f := newMembersFixture()
	route := membersTestRoutes[2]
	body := `{"personId":"` + strings.Repeat("a", 5000) + `"}`
	rec := httptest.NewRecorder()

	route.serve(f.handler(), rec, f.request(route, route.method, accessTestDocumentID, body))

	assertJSONError(t, rec, http.StatusBadRequest)
	if f.store.addCalls != 0 {
		t.Errorf("AddMember calls = %d, want 0", f.store.addCalls)
	}
}

func TestMembersAddMapsStoreErrors(t *testing.T) {
	for _, tc := range []struct {
		name       string
		err        error
		wantStatus int
	}{
		{name: "not owner", err: fmt.Errorf("authorize: %w", appdb.ErrNotOwner), wantStatus: http.StatusForbidden},
		{name: "already member", err: fmt.Errorf("insert: %w", appdb.ErrAlreadyMember), wantStatus: http.StatusConflict},
		{name: "person not found", err: fmt.Errorf("lookup: %w", appdb.ErrPersonNotFound), wantStatus: http.StatusNotFound},
		{name: "database failure", err: errors.New("database unavailable"), wantStatus: http.StatusBadGateway},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newMembersFixture()
			f.store.addErr = tc.err
			route := membersTestRoutes[2]
			rec := httptest.NewRecorder()

			route.serve(f.handler(), rec, f.request(route, route.method, accessTestDocumentID, route.body))

			assertJSONError(t, rec, tc.wantStatus)
			if f.store.addCalls != 1 {
				t.Errorf("AddMember calls = %d, want 1", f.store.addCalls)
			}
		})
	}
}

func TestMembersRemoveReturnsNoContent(t *testing.T) {
	f := newMembersFixture()
	route := membersTestRoutes[3]
	rec := httptest.NewRecorder()

	route.serve(f.handler(), rec, f.request(route, route.method, accessTestDocumentID, route.body))

	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204; body = %q", rec.Code, rec.Body.String())
	}
	if got := rec.Body.String(); got != "" {
		t.Errorf("body = %q, want empty", got)
	}
	if f.store.removeCalls != 1 || f.store.gotDocumentID != accessTestDocumentID || f.store.gotCallerID != "ada@example.com" || f.store.gotPersonID != "grace@example.com" {
		t.Errorf("RemoveMember calls/doc/caller/person = %d/%q/%q/%q, want 1/%q/ada@example.com/grace@example.com", f.store.removeCalls, f.store.gotDocumentID, f.store.gotCallerID, f.store.gotPersonID, accessTestDocumentID)
	}
}

func TestMembersRemoveMapsStoreErrors(t *testing.T) {
	for _, tc := range []struct {
		name       string
		err        error
		wantStatus int
	}{
		{name: "not owner", err: fmt.Errorf("authorize: %w", appdb.ErrNotOwner), wantStatus: http.StatusForbidden},
		{name: "last owner", err: fmt.Errorf("delete: %w", appdb.ErrLastOwner), wantStatus: http.StatusConflict},
		{name: "member not found", err: fmt.Errorf("lookup: %w", appdb.ErrMemberNotFound), wantStatus: http.StatusNotFound},
		{name: "database failure", err: errors.New("database unavailable"), wantStatus: http.StatusBadGateway},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newMembersFixture()
			f.store.removeErr = tc.err
			route := membersTestRoutes[3]
			rec := httptest.NewRecorder()

			route.serve(f.handler(), rec, f.request(route, route.method, accessTestDocumentID, route.body))

			assertJSONError(t, rec, tc.wantStatus)
			if f.store.removeCalls != 1 {
				t.Errorf("RemoveMember calls = %d, want 1", f.store.removeCalls)
			}
		})
	}
}

func TestMembersReadAndMentionStoreFailuresAreBadGateway(t *testing.T) {
	for _, tc := range []struct {
		name       string
		routeIndex int
		configure  func(*membersStore)
	}{
		{name: "bootstrap", routeIndex: 0, configure: func(s *membersStore) { s.bootstrapErr = errors.New("database unavailable") }},
		{name: "list", routeIndex: 1, configure: func(s *membersStore) { s.listErr = errors.New("database unavailable") }},
		{name: "list role", routeIndex: 1, configure: func(s *membersStore) { s.roleErr = errors.New("database unavailable") }},
		{name: "mention role", routeIndex: 4, configure: func(s *membersStore) { s.roleErr = errors.New("database unavailable") }},
		{name: "mention search", routeIndex: 4, configure: func(s *membersStore) {
			s.role = "member"
			s.rolePresent = true
			s.searchErr = errors.New("database unavailable")
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newMembersFixture()
			tc.configure(f.store)
			route := membersTestRoutes[tc.routeIndex]
			rec := httptest.NewRecorder()

			route.serve(f.handler(), rec, f.request(route, route.method, accessTestDocumentID, route.body))

			assertJSONError(t, rec, http.StatusBadGateway)
		})
	}
}

func TestMembersRejectMalformedDocumentBeforeAnyDependency(t *testing.T) {
	for _, route := range membersTestRoutes {
		t.Run(route.name, func(t *testing.T) {
			f := newMembersFixture()
			rec := httptest.NewRecorder()

			route.serve(f.handler(), rec, f.request(route, route.method, "not-a-uuid", route.body))

			assertJSONError(t, rec, http.StatusBadRequest)
			if f.sessions.getCalls != 0 || f.tokenCalls != 0 || f.checker.calls != 0 || f.store.totalCalls() != 0 {
				t.Errorf("session/token/checker/store calls = %d/%d/%d/%d, want all zero", f.sessions.getCalls, f.tokenCalls, f.checker.calls, f.store.totalCalls())
			}
		})
	}
}

func TestMembersAccessFailureStatusMappings(t *testing.T) {
	for _, tc := range []struct {
		name       string
		tokenErr   error
		checkErr   error
		wantStatus int
	}{
		{name: "unauthenticated", tokenErr: proxy.ErrUnauthenticated, wantStatus: http.StatusUnauthorized},
		{name: "forbidden", checkErr: flowdoc.ErrForbidden, wantStatus: http.StatusForbidden},
		{name: "not found", checkErr: flowdoc.ErrNotFound, wantStatus: http.StatusNotFound},
		{name: "unavailable", checkErr: errors.New("upstream unavailable"), wantStatus: http.StatusBadGateway},
	} {
		for _, route := range membersTestRoutes {
			t.Run(route.name+"/"+tc.name, func(t *testing.T) {
				f := newMembersFixture()
				f.tokenErr = tc.tokenErr
				f.checker.err = tc.checkErr
				rec := httptest.NewRecorder()

				route.serve(f.handler(), rec, f.request(route, route.method, accessTestDocumentID, route.body))

				assertJSONError(t, rec, tc.wantStatus)
				if f.store.totalCalls() != 0 {
					t.Errorf("store calls = %d, want 0", f.store.totalCalls())
				}
			})
		}
	}
}

func TestMembersNilStoreIsUnavailable(t *testing.T) {
	for _, route := range membersTestRoutes {
		t.Run(route.name, func(t *testing.T) {
			f := newMembersFixture()
			f.store = nil
			rec := httptest.NewRecorder()

			route.serve(NewMembersHandler(f.access, nil), rec, f.request(route, route.method, accessTestDocumentID, route.body))

			assertJSONError(t, rec, http.StatusServiceUnavailable)
		})
	}
}

func TestMembersRequireExpectedMethods(t *testing.T) {
	for _, route := range membersTestRoutes {
		t.Run(route.name, func(t *testing.T) {
			f := newMembersFixture()
			rec := httptest.NewRecorder()

			route.serve(f.handler(), rec, f.request(route, route.wrongVerb, "not-a-uuid", route.body))

			assertJSONError(t, rec, http.StatusMethodNotAllowed)
			if got := rec.Header().Get("Allow"); got != route.method {
				t.Errorf("Allow = %q, want %s", got, route.method)
			}
			if f.sessions.getCalls != 0 || f.tokenCalls != 0 || f.checker.calls != 0 || f.store.totalCalls() != 0 {
				t.Errorf("session/token/checker/store calls = %d/%d/%d/%d, want all zero", f.sessions.getCalls, f.tokenCalls, f.checker.calls, f.store.totalCalls())
			}
		})
	}
}
