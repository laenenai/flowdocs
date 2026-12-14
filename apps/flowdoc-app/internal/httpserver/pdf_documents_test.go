package httpserver

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/appdb"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/session"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/token"
)

const pdfTestDocumentID = "123e4567-e89b-42d3-a456-4266141740a1"

type pdfDocumentStoreFake struct {
	mu          sync.Mutex
	documents   map[string]appdb.PdfDocument
	members     map[string]map[string]string
	createErr   error
	listErr     error
	roleErr     error
	createCalls int
	roleCalls   int
}

func newPdfDocumentStoreFake() *pdfDocumentStoreFake {
	return &pdfDocumentStoreFake{
		documents: make(map[string]appdb.PdfDocument),
		members:   make(map[string]map[string]string),
	}
}

func (s *pdfDocumentStoreFake) CreatePdfDocument(_ context.Context, documentID, title string, creator appdb.Person) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.createCalls++
	if s.createErr != nil {
		return s.createErr
	}
	if _, exists := s.documents[documentID]; !exists {
		s.documents[documentID] = appdb.PdfDocument{ID: documentID, Title: title}
	}
	if s.members[documentID] == nil {
		s.members[documentID] = make(map[string]string)
	}
	if _, exists := s.members[documentID][creator.ID]; !exists {
		s.members[documentID][creator.ID] = "owner"
	}
	return nil
}

func (s *pdfDocumentStoreFake) ListPdfDocuments(_ context.Context, personID string) ([]appdb.PdfDocument, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.listErr != nil {
		return nil, s.listErr
	}
	documents := make([]appdb.PdfDocument, 0)
	for documentID, document := range s.documents {
		if _, present := s.members[documentID][personID]; present {
			documents = append(documents, document)
		}
	}
	sort.Slice(documents, func(i, j int) bool {
		if documents[i].CreatedAt.Equal(documents[j].CreatedAt) {
			return documents[i].ID > documents[j].ID
		}
		return documents[i].CreatedAt.After(documents[j].CreatedAt)
	})
	return documents, nil
}

func (s *pdfDocumentStoreFake) GetPdfDocumentAccess(_ context.Context, documentID, personID string) (appdb.PdfDocumentAccess, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.roleCalls++
	if s.roleErr != nil {
		return appdb.PdfDocumentAccess{}, s.roleErr
	}
	if _, exists := s.documents[documentID]; !exists {
		return appdb.PdfDocumentAccess{}, nil
	}
	role, present := s.members[documentID][personID]
	return appdb.PdfDocumentAccess{DocumentExists: true, Member: present, Role: role}, nil
}

func (s *pdfDocumentStoreFake) add(documentID, personID, role, title string, createdAt time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.documents[documentID] = appdb.PdfDocument{ID: documentID, Title: title, CreatedAt: createdAt}
	if s.members[documentID] == nil {
		s.members[documentID] = make(map[string]string)
	}
	s.members[documentID][personID] = role
}

func (s *pdfDocumentStoreFake) memberCount(documentID string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.members[documentID])
}

var _ appdb.PdfDocumentStore = (*pdfDocumentStoreFake)(nil)

type pdfDocumentsFixture struct {
	now      time.Time
	sessions session.Store
	store    *pdfDocumentStoreFake
	tokens   *pdfTokenSourceFake
}

type pdfTokenSourceFake struct {
	calls   int
	gotPath string
}

func (s *pdfTokenSourceFake) token(_ context.Context, r *http.Request) (string, error) {
	s.calls++
	s.gotPath = r.URL.Path
	return "node-session-token", nil
}

func newPdfDocumentsFixture() *pdfDocumentsFixture {
	now := time.Now()
	return &pdfDocumentsFixture{
		now: now,
		sessions: handlerSessionStore{sess: session.Session{
			ID:        "session-1",
			Identity:  token.Identity{ID: "user-1", Name: "Ada Lovelace", Email: " ADA@Example.COM "},
			ExpiresAt: now.Add(time.Hour),
		}},
		store:  newPdfDocumentStoreFake(),
		tokens: &pdfTokenSourceFake{},
	}
}

func (f *pdfDocumentsFixture) request(method, body string) *http.Request {
	r := httptest.NewRequest(method, "/bff/pdf-documents", strings.NewReader(body))
	r.AddCookie(&http.Cookie{Name: defaultSessionCookieName, Value: "session-1"})
	return r
}

func (f *pdfDocumentsFixture) handler(upstream *httptest.Server) http.Handler {
	return newPdfDocumentsHandler(f.sessions, "", f.tokens.token, f.store, upstream.URL, upstream.Client())
}

func TestPdfDocumentsCreateReturnsIDAndRecordsOwner(t *testing.T) {
	f := newPdfDocumentsFixture()
	var gotAuthorization, gotBody string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/pdf-documents" {
			t.Errorf("upstream request = %s %s, want POST /api/pdf-documents", r.Method, r.URL.Path)
		}
		gotAuthorization = r.Header.Get("Authorization")
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Fatal(err)
		}
		gotBody = string(body)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"id":"` + pdfTestDocumentID + `","title":"Quarterly report"}`))
	}))
	defer upstream.Close()
	rec := httptest.NewRecorder()

	f.handler(upstream).ServeHTTP(rec, f.request(http.MethodPost, `{"title":"Quarterly report"}`))

	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201; body = %q", rec.Code, rec.Body.String())
	}
	wantBody := `{"id":"` + pdfTestDocumentID + `","title":"Quarterly report"}`
	if rec.Body.String() != wantBody {
		t.Errorf("body = %q, want %q", rec.Body.String(), wantBody)
	}
	if gotAuthorization != "Bearer node-session-token" {
		t.Errorf("upstream Authorization = %q, want the session API token", gotAuthorization)
	}
	if gotBody != `{"title":"Quarterly report"}` {
		t.Errorf("upstream body = %q, want the create title", gotBody)
	}
	if f.tokens.gotPath != "/api/pdf-documents" {
		t.Errorf("token request path = %q, want /api/pdf-documents", f.tokens.gotPath)
	}
	if got := f.store.documents[pdfTestDocumentID].Title; got != "Quarterly report" {
		t.Errorf("stored title = %q, want Quarterly report", got)
	}
	if got := f.store.members[pdfTestDocumentID]["ada@example.com"]; got != "owner" {
		t.Errorf("stored caller role = %q, want owner", got)
	}
}

func TestPdfDocumentsDuplicateCreateDoesNotDuplicateMembership(t *testing.T) {
	f := newPdfDocumentsFixture()
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"id":"` + pdfTestDocumentID + `","title":"Quarterly report"}`))
	}))
	defer upstream.Close()
	handler := f.handler(upstream)

	for range 2 {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, f.request(http.MethodPost, `{"title":"Quarterly report"}`))
		if rec.Code != http.StatusCreated {
			t.Fatalf("create status = %d, want 201; body = %q", rec.Code, rec.Body.String())
		}
	}

	if f.store.createCalls != 2 || f.store.memberCount(pdfTestDocumentID) != 1 {
		t.Errorf("create calls/member count = %d/%d, want 2/1", f.store.createCalls, f.store.memberCount(pdfTestDocumentID))
	}
}

func TestPdfDocumentsCreateFailureDeletesUpstreamOrphan(t *testing.T) {
	f := newPdfDocumentsFixture()
	f.store.createErr = errors.New("insert failed")
	deleteCalls := 0
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/pdf-documents":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"id":"` + pdfTestDocumentID + `","title":"Quarterly report"}`))
		case r.Method == http.MethodDelete && r.URL.Path == "/api/documents/"+pdfTestDocumentID:
			deleteCalls++
			if got := r.Header.Get("Authorization"); got != "Bearer node-session-token" {
				t.Errorf("cleanup Authorization = %q, want the same session API token", got)
			}
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Errorf("unexpected upstream request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()
	rec := httptest.NewRecorder()

	f.handler(upstream).ServeHTTP(rec, f.request(http.MethodPost, `{"title":"Quarterly report"}`))

	assertJSONError(t, rec, http.StatusInternalServerError)
	if deleteCalls != 1 {
		t.Errorf("cleanup delete calls = %d, want 1", deleteCalls)
	}
}

func TestPdfDocumentsListReturnsOnlyCallersDocumentsNewestFirst(t *testing.T) {
	f := newPdfDocumentsFixture()
	base := time.Date(2026, 12, 9, 10, 0, 0, 0, time.UTC)
	f.store.add("123e4567-e89b-42d3-a456-426614174001", "ada@example.com", "owner", "Older", base)
	f.store.add(pdfTestDocumentID, "ada@example.com", "member", "Newest", base.Add(time.Hour))
	f.store.add("123e4567-e89b-42d3-a456-426614174002", "grace@example.com", "owner", "Private", base.Add(2*time.Hour))
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		t.Error("list must not call the Node API")
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer upstream.Close()
	rec := httptest.NewRecorder()

	f.handler(upstream).ServeHTTP(rec, f.request(http.MethodGet, ""))

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %q", rec.Code, rec.Body.String())
	}
	var response struct {
		Documents []struct {
			ID        string    `json:"id"`
			Title     string    `json:"title"`
			CreatedAt time.Time `json:"createdAt"`
		} `json:"documents"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatalf("decode list response: %v", err)
	}
	if len(response.Documents) != 2 {
		t.Fatalf("documents = %+v, want only the caller's two documents", response.Documents)
	}
	if response.Documents[0].ID != pdfTestDocumentID || response.Documents[0].Title != "Newest" || !response.Documents[0].CreatedAt.Equal(base.Add(time.Hour)) {
		t.Errorf("first document = %+v, want the caller's newest document", response.Documents[0])
	}
	if response.Documents[1].ID != "123e4567-e89b-42d3-a456-426614174001" || response.Documents[1].Title != "Older" {
		t.Errorf("second document = %+v, want the caller's older document", response.Documents[1])
	}
}
