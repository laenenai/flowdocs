package httpserver

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/appdb"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/auth"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/flowdoc"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/proxy"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/session"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/token"
)

// tokenSourceFixture wires the source the way main.go does: the real
// memory store, the real issuer, and a live session — only the clock
// and the cookie are the tests' own.
type tokenSourceFixture struct {
	sessions   *session.MemoryStore
	issuer     *token.Issuer
	public     any
	session    session.Session
	checker    *fakeMetadataChecker
	authorizer *auth.DemoTreeAuthorizer
	pdfStore   appdb.PdfDocumentStore
	// now is the clock the source reads; nil means time.Now.
	now func() time.Time
}

// newTokenSourceFixture creates the fixture with one live session.
func newTokenSourceFixture(t *testing.T) *tokenSourceFixture {
	t.Helper()
	issuer, publicKey := newTestIssuer(t)
	sessions := session.NewMemoryStore(testSessionTTL)
	created, err := sessions.Create(session.Session{
		Identity: token.Identity{
			ID:    "u1",
			Name:  "Ada",
			Email: "ada@example.com",
			Color: "#2563eb",
		},
	})
	if err != nil {
		t.Fatalf("sessions.Create error = %v, want nil", err)
	}
	authorizer, err := auth.NewDemoTreeAuthorizer("default", token.RoleOwner)
	if err != nil {
		t.Fatalf("auth.NewDemoTreeAuthorizer error = %v, want nil", err)
	}
	return &tokenSourceFixture{
		sessions:   sessions,
		issuer:     issuer,
		public:     publicKey,
		session:    created,
		checker:    &fakeMetadataChecker{metadata: treeMetadata()},
		authorizer: authorizer,
	}
}

// source returns the token source for bucket and role, reading the
// default flowdoc_sid cookie and the fixture's clock.
func (f *tokenSourceFixture) source(bucket, role string) proxy.TokenSource {
	return NewSessionTokenSource(f.sessions, f.issuer, f.checker, f.authorizer, f.pdfStore, "", bucket, role, f.now)
}

// get calls the source with the fixture session's cookie.
func (f *tokenSourceFixture) get(source proxy.TokenSource) (string, error) {
	r := httptest.NewRequest(http.MethodGet, "/api/documents", nil)
	r.AddCookie(&http.Cookie{Name: "flowdoc_sid", Value: f.session.ID})
	return source(context.Background(), r)
}

// minted scopes the fixture's identity into a token the source could
// never produce: a different bucket and role. String equality with it
// is therefore proof of reuse — any token the source signs for its own
// scope carries different claims and can never equal it, even in the
// same second (identical iat and exp truncate to the same second, but
// the claims still differ). The cached session keeps its own
// timestamps: the store's Update replaces the whole record, and a
// zero ExpiresAt would expire the session on the spot.
func (f *tokenSourceFixture) minted(t *testing.T, expires time.Time) string {
	t.Helper()
	signed, _, err := f.issuer.Sign(f.session.Identity, token.Scope{
		Bucket: "cached-bucket",
		Prefix: "",
		Role:   token.RoleViewer,
	})
	if err != nil {
		t.Fatalf("issuer.Sign error = %v, want nil", err)
	}
	sess := f.session
	sess.APIToken = signed
	sess.APIExpiry = expires
	if err := f.sessions.Update(sess); err != nil {
		t.Fatalf("sessions.Update error = %v, want nil", err)
	}
	return signed
}

// verifyToken parses got the way the FlowDoc API does, against the
// issuer's public key, and returns its claims — so the tests assert
// what the upstream will actually see.
func verifyToken(t *testing.T, f *tokenSourceFixture, got string) *token.Claims {
	t.Helper()
	claims := &token.Claims{}
	parsed, err := jwt.ParseWithClaims(
		got,
		claims,
		func(*jwt.Token) (any, error) { return f.public, nil },
		jwt.WithValidMethods([]string{"EdDSA"}),
		jwt.WithIssuer("https://flowdoc.test"),
		jwt.WithAudience("flowdoc"),
		jwt.WithExpirationRequired(),
	)
	if err != nil {
		t.Fatalf("ParseWithClaims error = %v, want nil", err)
	}
	if !parsed.Valid {
		t.Fatal("the minted token does not verify against the issuer's public key")
	}
	return claims
}

// TestTokenSourceRequiresACookie pins the anonymous path: no cookie,
// no session, no token — and the error is the sentinel the proxy
// answers with a 401 that never reaches the upstream.
func TestTokenSourceRequiresACookie(t *testing.T) {
	f := newTokenSourceFixture(t)
	source := f.source("default", token.RoleOwner)

	r := httptest.NewRequest(http.MethodGet, "/api/documents", nil)
	got, err := source(context.Background(), r)

	if err == nil {
		t.Fatalf("error = nil, want ErrUnauthenticated; token = %q", got)
	}
	if !errors.Is(err, proxy.ErrUnauthenticated) {
		t.Errorf("error = %v, want proxy.ErrUnauthenticated", err)
	}
	if got != "" {
		t.Errorf("token = %q, want empty", got)
	}
}

// TestTokenSourceRefusesUnknownAndExpiredSessions pins that an
// unknown cookie value and a session the store already considers
// expired answer the same sentinel: the browser learns only that it is
// unauthenticated, never which sessions exist.
func TestTokenSourceRefusesUnknownAndExpiredSessions(t *testing.T) {
	// An unknown ID: the store answers ErrNotFound.
	f := newTokenSourceFixture(t)
	source := f.source("default", token.RoleOwner)
	r := httptest.NewRequest(http.MethodGet, "/api/documents", nil)
	r.AddCookie(&http.Cookie{Name: "flowdoc_sid", Value: "no-such-session"})
	if _, err := source(context.Background(), r); !errors.Is(err, proxy.ErrUnauthenticated) {
		t.Errorf("unknown session: error = %v, want proxy.ErrUnauthenticated", err)
	}

	// A negative TTL expires the session the moment it is created: the
	// store itself answers ErrNotFound on Get, the way any store whose
	// janitor ran mid-request would.
	expired := session.NewMemoryStore(-time.Minute)
	created, err := expired.Create(session.Session{})
	if err != nil {
		t.Fatalf("expired.Create error = %v, want nil", err)
	}
	expiredSource := NewSessionTokenSource(expired, f.issuer, f.checker, f.authorizer, f.pdfStore, "", "default", token.RoleOwner, nil)
	r = httptest.NewRequest(http.MethodGet, "/api/documents", nil)
	r.AddCookie(&http.Cookie{Name: "flowdoc_sid", Value: created.ID})
	if _, err := expiredSource(context.Background(), r); !errors.Is(err, proxy.ErrUnauthenticated) {
		t.Errorf("expired session: error = %v, want proxy.ErrUnauthenticated", err)
	}
}

// TestTokenSourceMintsAndCachesToken pins the mint itself: a fresh
// session gets a bucket-scoped token whose claims name the session's
// user, and the token lands in the session's cache for the next
// request to reuse.
func TestTokenSourceMintsAndCachesToken(t *testing.T) {
	f := newTokenSourceFixture(t)
	source := f.source("default", token.RoleOwner)

	got, err := f.get(source)
	if err != nil {
		t.Fatalf("source error = %v, want nil", err)
	}
	if got == "" {
		t.Fatal("source returned an empty token for a live session")
	}

	// What the upstream will see: the session's user in a bucket-wide
	// owner scope.
	claims := verifyToken(t, f, got)
	if claims.Subject != "u1" {
		t.Errorf("sub = %q, want u1", claims.Subject)
	}
	if claims.Name != "Ada" {
		t.Errorf("name = %q, want Ada", claims.Name)
	}
	if claims.Bucket != "default" {
		t.Errorf("bucket = %q, want default", claims.Bucket)
	}
	if claims.Prefix != "" {
		t.Errorf("prefix = %q, want the whole bucket", claims.Prefix)
	}
	if claims.Role != token.RoleOwner {
		t.Errorf("role = %q, want owner", claims.Role)
	}

	// The cache: the token and its expiry are stored, and nothing else
	// about the session moved — Update replaces the whole record, so
	// the timestamps must survive the mint unchanged.
	stored, err := f.sessions.Get(f.session.ID)
	if err != nil {
		t.Fatalf("sessions.Get error = %v, want nil", err)
	}
	if stored.APIToken != got {
		t.Errorf("session APIToken = %q, want the minted token", stored.APIToken)
	}
	if stored.APIExpiry.IsZero() {
		t.Error("session APIExpiry is zero, want the token's expiry")
	}
	if !stored.APIExpiry.After(time.Now()) {
		t.Errorf("session APIExpiry = %v, want in the future", stored.APIExpiry)
	}
	if !stored.CreatedAt.Equal(f.session.CreatedAt) {
		t.Errorf("session CreatedAt = %v, want the store's %v", stored.CreatedAt, f.session.CreatedAt)
	}
	if !stored.ExpiresAt.Equal(f.session.ExpiresAt) {
		t.Errorf("session ExpiresAt = %v, want the store's %v", stored.ExpiresAt, f.session.ExpiresAt)
	}
}

// TestTokenSourceReusesCachedToken pins the reuse: a cached token with
// more than a minute of life comes back untouched. The cached token
// was signed for a different bucket and role, so equality with it is
// proof the source signed nothing.
func TestTokenSourceReusesCachedToken(t *testing.T) {
	f := newTokenSourceFixture(t)
	cached := f.minted(t, time.Now().Add(5*time.Minute))
	source := f.source("default", token.RoleOwner)

	got, err := f.get(source)
	if err != nil {
		t.Fatalf("source error = %v, want nil", err)
	}
	if got != cached {
		t.Errorf("token = %q, want the cached %q", got, cached)
	}

	// The cache survives the request untouched.
	stored, err := f.sessions.Get(f.session.ID)
	if err != nil {
		t.Fatalf("sessions.Get error = %v, want nil", err)
	}
	if stored.APIToken != cached {
		t.Errorf("session APIToken = %q, want the cache left alone", stored.APIToken)
	}
}

// TestTokenSourceRemintsAnExpiringToken pins the other half of the
// cache rule: a token inside its last minute is spent, and the source
// signs a fresh one — proven by the change, since the cached token was
// signed for a different scope the source would never reproduce.
func TestTokenSourceRemintsAnExpiringToken(t *testing.T) {
	f := newTokenSourceFixture(t)
	cached := f.minted(t, time.Now().Add(30*time.Second))
	source := f.source("default", token.RoleOwner)

	got, err := f.get(source)
	if err != nil {
		t.Fatalf("source error = %v, want nil", err)
	}
	if got == cached {
		t.Fatalf("token = the cached %q, want a fresh mint", got)
	}

	// The fresh token carries the source's own scope, not the cached
	// one's, and replaces the cache.
	claims := verifyToken(t, f, got)
	if claims.Bucket != "default" || claims.Role != token.RoleOwner {
		t.Errorf("claims bucket/role = %q/%q, want default/owner", claims.Bucket, claims.Role)
	}
	stored, err := f.sessions.Get(f.session.ID)
	if err != nil {
		t.Fatalf("sessions.Get error = %v, want nil", err)
	}
	if stored.APIToken != got {
		t.Errorf("session APIToken = %q, want the freshly minted token", stored.APIToken)
	}
}

// TestTokenSourceReuseWindow pins the window's edge with a frozen
// clock: strictly more than a minute of life means reuse, a minute or
// less means a fresh mint. The cached value is an opaque string, so
// equality with it proves reuse without any signature to collide with.
func TestTokenSourceReuseWindow(t *testing.T) {
	frozen := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	const window = 60 * time.Second
	for _, table := range []struct {
		name  string
		toGo  time.Duration
		reuse bool
	}{
		{"just over the window", window + time.Nanosecond, true},
		{"exactly the window", window, false},
		{"just inside the window", window - time.Nanosecond, false},
	} {
		t.Run(table.name, func(t *testing.T) {
			f := newTokenSourceFixture(t)
			f.now = func() time.Time { return frozen }
			cached := f.minted(t, frozen.Add(table.toGo))
			source := f.source("default", token.RoleOwner)

			got, err := f.get(source)
			if err != nil {
				t.Fatalf("source error = %v, want nil", err)
			}
			if table.reuse && got != cached {
				t.Errorf("token = %q, want the cached token reused", got)
			}
			if !table.reuse && got == cached {
				t.Errorf("token = the cached %q, want a fresh mint", got)
			}
		})
	}
}

// updateFailingStore wraps the real memory store but fails Update,
// which is what a store whose session expired between the source's Get
// and its Update looks like.
type updateFailingStore struct {
	sessions session.Store
	err      error
}

func (s updateFailingStore) Create(sess session.Session) (session.Session, error) {
	return s.sessions.Create(sess)
}

func (s updateFailingStore) Get(id string) (session.Session, error) {
	return s.sessions.Get(id)
}

func (s updateFailingStore) Update(session.Session) error { return s.err }

func (s updateFailingStore) Delete(id string) error { return s.sessions.Delete(id) }

// Compile-time proof that the fake satisfies the interface the source
// depends on.
var _ session.Store = updateFailingStore{}

// TestTokenSourceUpdateFailureIsUnauthenticated pins the race the
// ruling names: a session that expires after the Get but before the
// Update — the Update answers ErrNotFound — is an unauthenticated
// browser, so the proxy answers 401, not 500.
func TestTokenSourceUpdateFailureIsUnauthenticated(t *testing.T) {
	f := newTokenSourceFixture(t)
	sessions := updateFailingStore{sessions: f.sessions, err: session.ErrNotFound}
	source := NewSessionTokenSource(sessions, f.issuer, f.checker, f.authorizer, f.pdfStore, "", "default", token.RoleOwner, nil)

	_, err := f.get(source)

	if err == nil {
		t.Fatal("error = nil, want ErrUnauthenticated")
	}
	if !errors.Is(err, proxy.ErrUnauthenticated) {
		t.Errorf("error = %v, want proxy.ErrUnauthenticated", err)
	}
}

// TestTokenSourceSigningFailureIsNotUnauthenticated pins that a
// signing failure is the server's own fault: the browser is not
// anonymous, so the proxy must answer 500, never 401. The failure is
// forced with a bucket the signer refuses — the shape a
// misconfiguration produces.
func TestTokenSourceSigningFailureIsNotUnauthenticated(t *testing.T) {
	f := newTokenSourceFixture(t)
	source := f.source("Not-A-Bucket", token.RoleOwner)

	got, err := f.get(source)

	if err == nil {
		t.Fatalf("error = nil, want a signing failure; token = %q", got)
	}
	if errors.Is(err, proxy.ErrUnauthenticated) {
		t.Errorf("error = %v, want a signing failure the proxy answers 500 with", err)
	}
	if got != "" {
		t.Errorf("token = %q, want empty", got)
	}
}

// TestTokenSourceConcurrentFirstRequestsAreRaceFree pins the review
// finding: the source built with an empty cookie name — the supported
// default-cookie configuration — must resolve the default once, before
// the closure exists, because a per-request write to a captured
// variable is a data race the moment two first requests run at once.
// The requests are anonymous, the cheapest path that reaches the
// captured name from every goroutine, and every one must answer the
// unauthenticated sentinel. Meaningful under go test -race.
func TestTokenSourceConcurrentFirstRequestsAreRaceFree(t *testing.T) {
	f := newTokenSourceFixture(t)
	source := NewSessionTokenSource(f.sessions, f.issuer, f.checker, f.authorizer, f.pdfStore, "", "default", token.RoleOwner, nil)

	const callers = 32
	var wg sync.WaitGroup
	for i := 0; i < callers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r := httptest.NewRequest(http.MethodGet, "/api/documents", nil)
			got, err := source(context.Background(), r)
			if !errors.Is(err, proxy.ErrUnauthenticated) {
				t.Errorf("error = %v, want proxy.ErrUnauthenticated", err)
			}
			if got != "" {
				t.Errorf("token = %q, want empty", got)
			}
		}()
	}
	wg.Wait()
}

// TestTokenSourceReadsTheConfiguredCookieName pins that the cookie
// name is the caller's: a source built for a custom name ignores the
// default flowdoc_sid cookie entirely.
func TestTokenSourceReadsTheConfiguredCookieName(t *testing.T) {
	f := newTokenSourceFixture(t)
	source := NewSessionTokenSource(f.sessions, f.issuer, f.checker, f.authorizer, f.pdfStore, "my_sid", "default", token.RoleOwner, nil)

	// The default cookie is ignored.
	r := httptest.NewRequest(http.MethodGet, "/api/documents", nil)
	r.AddCookie(&http.Cookie{Name: "flowdoc_sid", Value: f.session.ID})
	if _, err := source(context.Background(), r); !errors.Is(err, proxy.ErrUnauthenticated) {
		t.Errorf("default cookie: error = %v, want proxy.ErrUnauthenticated", err)
	}

	// The configured cookie works.
	r = httptest.NewRequest(http.MethodGet, "/api/documents", nil)
	r.AddCookie(&http.Cookie{Name: "my_sid", Value: f.session.ID})
	if _, err := source(context.Background(), r); err != nil {
		t.Errorf("configured cookie: error = %v, want nil", err)
	}
}

// TestTokenSourceMintsTreeGrantForDocumentPath pins the tree-aware
// branch: a document-addressed request verifies metadata with a viewer
// credential, then signs the ordinary token with the canonical
// tree-wide grant. The document-addressed token is never cached.
func TestTokenSourceMintsTreeGrantForDocumentPath(t *testing.T) {
	f := newTokenSourceFixture(t)
	source := f.source("default", token.RoleOwner)

	r := httptest.NewRequest(http.MethodGet, "/api/documents/"+testDocumentID, nil)
	r.AddCookie(&http.Cookie{Name: "flowdoc_sid", Value: f.session.ID})
	got, err := source(context.Background(), r)
	if err != nil {
		t.Fatalf("source error = %v, want nil", err)
	}

	claims := verifyToken(t, f, got)
	if claims.Doc != testDocumentID {
		t.Errorf("doc = %q, want the requested document", claims.Doc)
	}
	if len(claims.TreeGrants) != 1 {
		t.Fatalf("treeGrants = %+v, want one grant", claims.TreeGrants)
	}
	want := token.TreeGrant{TreeID: testDocumentID, Bucket: "default", Prefix: "", Role: token.RoleOwner}
	if claims.TreeGrants[0] != want {
		t.Errorf("treeGrants[0] = %+v, want %+v", claims.TreeGrants[0], want)
	}
	if strings.Contains(got, "templateRoles") {
		t.Error("token payload mentions the removed templateRoles claim")
	}

	// The metadata credential is a viewer token with no tree grant.
	if f.checker.calls != 1 || f.checker.gotDoc != testDocumentID {
		t.Fatalf("checker calls/doc = %d/%q, want 1/%q", f.checker.calls, f.checker.gotDoc, testDocumentID)
	}
	metadataClaims := verifyToken(t, f, f.checker.gotToken)
	if metadataClaims.Role != token.RoleViewer || len(metadataClaims.TreeGrants) != 0 {
		t.Errorf("metadata token role/grants = %q/%+v, want viewer/none", metadataClaims.Role, metadataClaims.TreeGrants)
	}

	// A per-tree token is never cached: reusing it for a different tree
	// would be wrong.
	stored, err := f.sessions.Get(f.session.ID)
	if err != nil {
		t.Fatalf("sessions.Get error = %v, want nil", err)
	}
	if stored.APIToken != "" {
		t.Errorf("session APIToken = %q, want the document token not cached", stored.APIToken)
	}
}

// TestTokenSourceMintsTreeGrantForDescendantPath pins that any path
// below a document gets the same verified grant, because the SPA's tree
// and review calls all start /api/documents/<id>.
func TestTokenSourceMintsTreeGrantForDescendantPath(t *testing.T) {
	f := newTokenSourceFixture(t)
	source := f.source("default", token.RoleOwner)

	r := httptest.NewRequest(http.MethodGet, "/api/documents/"+testDocumentID+"/tree/requirements", nil)
	r.AddCookie(&http.Cookie{Name: "flowdoc_sid", Value: f.session.ID})
	got, err := source(context.Background(), r)
	if err != nil {
		t.Fatalf("source error = %v, want nil", err)
	}
	claims := verifyToken(t, f, got)
	if len(claims.TreeGrants) != 1 || claims.TreeGrants[0].TreeID != testDocumentID {
		t.Errorf("treeGrants = %+v, want the tree grant", claims.TreeGrants)
	}
}

// TestTokenSourceSendsNoTreeGrantForTemplatePath pins the other branch:
// collection and template requests reuse the ordinary bucket token and
// never call the metadata API.
func TestTokenSourceSendsNoTreeGrantForTemplatePath(t *testing.T) {
	f := newTokenSourceFixture(t)
	source := f.source("default", token.RoleOwner)

	r := httptest.NewRequest(http.MethodGet, "/api/templates", nil)
	r.AddCookie(&http.Cookie{Name: "flowdoc_sid", Value: f.session.ID})
	got, err := source(context.Background(), r)
	if err != nil {
		t.Fatalf("source error = %v, want nil", err)
	}
	claims := verifyToken(t, f, got)
	if len(claims.TreeGrants) != 0 {
		t.Errorf("treeGrants = %+v, want none for a template request", claims.TreeGrants)
	}
	if f.checker.calls != 0 {
		t.Errorf("checker called %d times, want 0", f.checker.calls)
	}
}

// TestTokenSourceFailsClosedForDocumentVerdicts pins the fail-closed
// rule: a document-addressed request never falls back to an ordinary
// bucket token. A missing/refused/non-tree verdict answers its proxy
// sentinel, a metadata outage answers ErrUpstream, and no token is
// returned in any case.
func TestTokenSourceFailsClosedForDocumentVerdicts(t *testing.T) {
	for name, tc := range map[string]struct {
		err  error
		want error
	}{
		"missing document": {flowdoc.ErrNotFound, proxy.ErrNotFound},
		"refused document": {flowdoc.ErrForbidden, proxy.ErrForbidden},
		"non-tree":         {flowdoc.ErrNotTree, proxy.ErrForbidden},
		"metadata outage":  {errors.New("connection reset by peer"), proxy.ErrUpstream},
	} {
		t.Run(name, func(t *testing.T) {
			f := newTokenSourceFixture(t)
			f.checker.err = tc.err
			source := f.source("default", token.RoleOwner)

			r := httptest.NewRequest(http.MethodGet, "/api/documents/"+testDocumentID, nil)
			r.AddCookie(&http.Cookie{Name: "flowdoc_sid", Value: f.session.ID})
			got, err := source(context.Background(), r)
			if got != "" {
				t.Errorf("token = %q, want no token", got)
			}
			if !errors.Is(err, tc.want) {
				t.Errorf("error = %v, want %v", err, tc.want)
			}
		})
	}
}

// TestTokenSourceFailsClosedWhenAuthorizerRefuses pins the other half of
// the fail-closed rule: verified metadata that the authorizer refuses
// yields no token and the 403 sentinel, never a broader owner token.
func TestTokenSourceFailsClosedWhenAuthorizerRefuses(t *testing.T) {
	f := newTokenSourceFixture(t)
	source := NewSessionTokenSource(f.sessions, f.issuer, f.checker, refusingAuthorizer{}, f.pdfStore, "", "default", token.RoleOwner, nil)

	r := httptest.NewRequest(http.MethodGet, "/api/documents/"+testDocumentID, nil)
	r.AddCookie(&http.Cookie{Name: "flowdoc_sid", Value: f.session.ID})
	got, err := source(context.Background(), r)
	if got != "" {
		t.Errorf("token = %q, want no token", got)
	}
	if !errors.Is(err, proxy.ErrForbidden) {
		t.Errorf("error = %v, want proxy.ErrForbidden", err)
	}
}

// mapMetadataChecker resolves each requested document independently, which
// the fixed fake cannot express. Missing ids answer ErrNotFound unless an
// explicit error is configured.
type mapMetadataChecker struct {
	metadata map[string]flowdoc.TreeMetadata
	errs     map[string]error
	calls    []string
	tokens   []string
}

func (m *mapMetadataChecker) Metadata(_ context.Context, token, documentID string) (flowdoc.TreeMetadata, error) {
	m.calls = append(m.calls, documentID)
	m.tokens = append(m.tokens, token)
	if err := m.errs[documentID]; err != nil {
		return flowdoc.TreeMetadata{}, err
	}
	metadata, ok := m.metadata[documentID]
	if !ok {
		return flowdoc.TreeMetadata{}, flowdoc.ErrNotFound
	}
	return metadata, nil
}

var _ flowdoc.TreeMetadataChecker = (*mapMetadataChecker)(nil)

// eventsRequest builds the SPA's tab-stream request with a live cookie.
func (f *tokenSourceFixture) eventsRequest(query string) *http.Request {
	r := httptest.NewRequest(http.MethodGet, "/api/events?"+query, nil)
	r.AddCookie(&http.Cookie{Name: "flowdoc_sid", Value: f.session.ID})
	return r
}

// contentEventsRequest builds the preview wake-up stream request with a live
// cookie.
func (f *tokenSourceFixture) contentEventsRequest(query string) *http.Request {
	r := httptest.NewRequest(http.MethodGet, "/api/content-events?"+query, nil)
	r.AddCookie(&http.Cookie{Name: "flowdoc_sid", Value: f.session.ID})
	return r
}

// eventTreeMetadata is the verified tree projection for one requested id.
func eventTreeMetadata(id string) flowdoc.TreeMetadata {
	return flowdoc.TreeMetadata{ID: id, Bucket: "default", Key: "trees/" + id, Kind: "tree"}
}

// TestTokenSourceMintsOneGrantPerEventDocument pins the events branch: the
// tab names several documents, each is verified with its own viewer
// credential, and the signed token carries one independent tree-wide grant
// per tree. The token is not cached.
func TestTokenSourceMintsOneGrantPerEventDocument(t *testing.T) {
	const secondTreeID = "123e4567-e89b-42d3-a456-426614174001"
	f := newTokenSourceFixture(t)
	checker := &mapMetadataChecker{metadata: map[string]flowdoc.TreeMetadata{
		testDocumentID: eventTreeMetadata(testDocumentID),
		secondTreeID:   eventTreeMetadata(secondTreeID),
	}}
	source := NewSessionTokenSource(f.sessions, f.issuer, checker, f.authorizer, f.pdfStore, "", "default", token.RoleOwner, nil)

	// A duplicate document is checked once and contributes one grant.
	r := f.eventsRequest("documents=" + testDocumentID + "," + secondTreeID + "," + testDocumentID)
	got, err := source(context.Background(), r)
	if err != nil {
		t.Fatalf("source error = %v, want nil", err)
	}

	claims := verifyToken(t, f, got)
	if claims.Doc != "" {
		t.Errorf("doc = %q, want no document narrowing on a tab stream", claims.Doc)
	}
	if claims.Bucket != "default" || claims.Role != token.RoleOwner {
		t.Errorf("bucket/role = %q/%q, want default/owner", claims.Bucket, claims.Role)
	}
	if len(claims.TreeGrants) != 2 {
		t.Fatalf("treeGrants = %+v, want two grants", claims.TreeGrants)
	}
	if claims.TreeGrants[0].TreeID != testDocumentID || claims.TreeGrants[1].TreeID != secondTreeID {
		t.Errorf("treeGrants = %+v, want one grant per requested tree", claims.TreeGrants)
	}
	if len(checker.calls) != 2 || checker.calls[0] != testDocumentID || checker.calls[1] != secondTreeID {
		t.Fatalf("checker calls = %v, want [%s %s]", checker.calls, testDocumentID, secondTreeID)
	}
	for index, metadataToken := range checker.tokens {
		metadataClaims := verifyToken(t, f, metadataToken)
		wantDoc := checker.calls[index]
		if metadataClaims.Role != token.RoleViewer || metadataClaims.Doc != wantDoc || len(metadataClaims.TreeGrants) != 0 {
			t.Errorf("metadata token %d = role %q doc %q grants %+v, want viewer/%s/none",
				index, metadataClaims.Role, metadataClaims.Doc, metadataClaims.TreeGrants, wantDoc)
		}
	}

	// Event tokens carry per-tree grants and are never cached.
	stored, err := f.sessions.Get(f.session.ID)
	if err != nil {
		t.Fatalf("sessions.Get error = %v, want nil", err)
	}
	if stored.APIToken != "" {
		t.Errorf("session APIToken = %q, want the event token not cached", stored.APIToken)
	}
}

// TestTokenSourceIgnoresClientSuppliedGrants pins that the only grants in an
// event token are the verified ones: a treeGrants query parameter is not an
// input the source reads.
func TestTokenSourceIgnoresClientSuppliedGrants(t *testing.T) {
	const forgedTreeID = "123e4567-e89b-42d3-a456-4266141740ff"
	f := newTokenSourceFixture(t)
	checker := &mapMetadataChecker{metadata: map[string]flowdoc.TreeMetadata{
		testDocumentID: eventTreeMetadata(testDocumentID),
	}}
	source := NewSessionTokenSource(f.sessions, f.issuer, checker, f.authorizer, f.pdfStore, "", "default", token.RoleOwner, nil)

	r := f.eventsRequest("documents=" + testDocumentID + "&treeGrants=" + forgedTreeID + "&role=viewer")
	got, err := source(context.Background(), r)
	if err != nil {
		t.Fatalf("source error = %v, want nil", err)
	}
	claims := verifyToken(t, f, got)
	if len(claims.TreeGrants) != 1 || claims.TreeGrants[0].TreeID != testDocumentID {
		t.Errorf("treeGrants = %+v, want only the verified tree", claims.TreeGrants)
	}
	for _, grant := range claims.TreeGrants {
		if grant.TreeID == forgedTreeID {
			t.Errorf("token carried the client-supplied grant %q", forgedTreeID)
		}
	}
}

// TestTokenSourceMintsContentStreamGrantsBeyondTheTabLimit proves that a
// FlowDoc with more than eight sections can still subscribe every preview:
// each section id verifies against the same tree, so the signed token still
// carries one grant.
func TestTokenSourceMintsContentStreamGrantsBeyondTheTabLimit(t *testing.T) {
	const treeID = "123e4567-e89b-42d3-a456-426614174010"
	f := newTokenSourceFixture(t)
	checker := &mapMetadataChecker{metadata: map[string]flowdoc.TreeMetadata{}}
	ids := make([]string, 0, 12)
	for index := 0; index < 12; index += 1 {
		id := fmt.Sprintf("123e4567-e89b-42d3-a456-%012d", index+1)
		ids = append(ids, id)
		checker.metadata[id] = flowdoc.TreeMetadata{
			ID: treeID, Bucket: "default", Key: "trees/" + treeID, Kind: "tree",
			ContentDocumentID: id,
		}
	}
	source := NewSessionTokenSource(f.sessions, f.issuer, checker, f.authorizer, f.pdfStore, "", "default", token.RoleOwner, nil)

	got, err := source(context.Background(), f.contentEventsRequest("documents="+strings.Join(ids, ",")))
	if err != nil {
		t.Fatalf("source error = %v, want nil", err)
	}
	claims := verifyToken(t, f, got)
	if len(claims.TreeGrants) != 1 || claims.TreeGrants[0].TreeID != treeID {
		t.Fatalf("treeGrants = %+v, want one grant for %s", claims.TreeGrants, treeID)
	}
	if len(checker.calls) != len(ids) {
		t.Errorf("checker calls = %d, want %d", len(checker.calls), len(ids))
	}
}

// TestTokenSourceRejectsTooManyEventDocuments pins the eight-grant envelope:
// a tab cannot fan out beyond it, and nothing is verified or signed.
func TestTokenSourceRejectsTooManyEventDocuments(t *testing.T) {
	f := newTokenSourceFixture(t)
	source := f.source("default", token.RoleOwner)
	ids := make([]string, 0, maxEventTreeDocuments+1)
	for index := 0; index <= maxEventTreeDocuments; index++ {
		ids = append(ids, fmt.Sprintf("123e4567-e89b-42d3-a456-%012d", index+1))
	}
	r := f.eventsRequest("documents=" + strings.Join(ids, ","))
	got, err := source(context.Background(), r)
	if got != "" {
		t.Errorf("token = %q, want no token", got)
	}
	if !errors.Is(err, proxy.ErrForbidden) {
		t.Errorf("error = %v, want proxy.ErrForbidden", err)
	}
	if f.checker.calls != 0 {
		t.Errorf("checker called %d times, want 0 before the limit check", f.checker.calls)
	}
}

// TestTokenSourceFailsClosedForEventDocumentVerdicts pins all-or-nothing
// verification: one bad document refuses the whole tab stream with no token.
func TestTokenSourceFailsClosedForEventDocumentVerdicts(t *testing.T) {
	const secondTreeID = "123e4567-e89b-42d3-a456-426614174002"
	for name, tc := range map[string]struct {
		err  error
		want error
	}{
		"non-tree":        {flowdoc.ErrNotTree, proxy.ErrForbidden},
		"refused":         {flowdoc.ErrForbidden, proxy.ErrForbidden},
		"unknown":         {flowdoc.ErrNotFound, proxy.ErrNotFound},
		"metadata outage": {errors.New("connection reset by peer"), proxy.ErrUpstream},
	} {
		t.Run(name, func(t *testing.T) {
			f := newTokenSourceFixture(t)
			checker := &mapMetadataChecker{
				metadata: map[string]flowdoc.TreeMetadata{
					testDocumentID: eventTreeMetadata(testDocumentID),
				},
				errs: map[string]error{secondTreeID: tc.err},
			}
			source := NewSessionTokenSource(f.sessions, f.issuer, checker, f.authorizer, f.pdfStore, "", "default", token.RoleOwner, nil)
			r := f.eventsRequest("documents=" + testDocumentID + "," + secondTreeID)
			got, err := source(context.Background(), r)
			if got != "" {
				t.Errorf("token = %q, want no token", got)
			}
			if !errors.Is(err, tc.want) {
				t.Errorf("error = %v, want %v", err, tc.want)
			}
			stored, getErr := f.sessions.Get(f.session.ID)
			if getErr != nil {
				t.Fatalf("sessions.Get error = %v, want nil", getErr)
			}
			if stored.APIToken != "" {
				t.Errorf("session APIToken = %q, want no partial token cached", stored.APIToken)
			}
		})
	}
}

// TestTokenSourceEventEdgeCases pins the empty and absent parameter cases:
// an empty documents parameter fails closed, while an events path with no
// parameter keeps the ordinary bucket token for the upstream to judge.
func TestTokenSourceEventEdgeCases(t *testing.T) {
	f := newTokenSourceFixture(t)
	source := f.source("default", token.RoleOwner)

	empty, err := source(context.Background(), f.eventsRequest("documents="))
	if empty != "" || !errors.Is(err, proxy.ErrForbidden) {
		t.Errorf("empty documents: token/error = %q/%v, want empty/proxy.ErrForbidden", empty, err)
	}

	absent, err := source(context.Background(), f.eventsRequest("other=1"))
	if err != nil {
		t.Fatalf("absent documents error = %v, want nil", err)
	}
	claims := verifyToken(t, f, absent)
	if len(claims.TreeGrants) != 0 {
		t.Errorf("treeGrants = %+v, want none without a documents parameter", claims.TreeGrants)
	}
}

// TestTokenSourceEventGrantForASectionContentDocument pins the section path:
// metadata resolves the content document to its owning tree, and the grant
// names that tree rather than the content document.
func TestTokenSourceEventGrantForASectionContentDocument(t *testing.T) {
	const contentID = "123e4567-e89b-42d3-a456-426614174003"
	f := newTokenSourceFixture(t)
	checker := &mapMetadataChecker{metadata: map[string]flowdoc.TreeMetadata{
		contentID: {
			ID: testDocumentID, Bucket: "default", Key: "trees/spec", Kind: "tree",
			ContentDocumentID: contentID,
		},
	}}
	source := NewSessionTokenSource(f.sessions, f.issuer, checker, f.authorizer, f.pdfStore, "", "default", token.RoleOwner, nil)
	got, err := source(context.Background(), f.eventsRequest("documents="+contentID))
	if err != nil {
		t.Fatalf("source error = %v, want nil", err)
	}
	claims := verifyToken(t, f, got)
	if len(claims.TreeGrants) != 1 || claims.TreeGrants[0].TreeID != testDocumentID {
		t.Errorf("treeGrants = %+v, want the owning tree %s", claims.TreeGrants, testDocumentID)
	}
}

// commentsEventsRequest builds the SPA's comments stream request with a
// live cookie.
func (f *tokenSourceFixture) commentsEventsRequest(documentID, query string) *http.Request {
	r := httptest.NewRequest(http.MethodGet, "/api/documents/"+documentID+"/comments/events"+query, nil)
	r.AddCookie(&http.Cookie{Name: "flowdoc_sid", Value: f.session.ID})
	return r
}

// TestTokenSourceMintsReadTokenForCommentsEvents pins the comments stream
// branch: /api/documents/<uuid>/comments/events mints a document-scoped
// read credential — the viewer role is the least the server accepts for
// the stream's read check — without verifying a tree, so a non-tree
// document still gets its stream. The documents= parameter cannot divert
// the request into the tab-stream branch: the token names the document,
// carries no grant, and the checker is never asked anything.
func TestTokenSourceMintsReadTokenForCommentsEvents(t *testing.T) {
	f := newTokenSourceFixture(t)
	// A non-tree document: metadata verification would refuse it, so a
	// mint that succeeds proves none happened.
	f.checker.err = flowdoc.ErrNotTree
	source := f.source("default", token.RoleOwner)

	got, err := source(context.Background(), f.commentsEventsRequest(testDocumentID, "?documents=not-a-uuid"))
	if err != nil {
		t.Fatalf("source error = %v, want nil", err)
	}

	claims := verifyToken(t, f, got)
	if claims.Doc != testDocumentID {
		t.Errorf("doc = %q, want the requested document", claims.Doc)
	}
	if claims.Bucket != "default" || claims.Prefix != "" {
		t.Errorf("bucket/prefix = %q/%q, want default and the whole bucket", claims.Bucket, claims.Prefix)
	}
	if claims.Role != token.RoleViewer {
		t.Errorf("role = %q, want viewer, the least role the server accepts for read", claims.Role)
	}
	if len(claims.TreeGrants) != 0 {
		t.Errorf("treeGrants = %+v, want none: the comments stream is not a tab stream", claims.TreeGrants)
	}

	// No tree was verified and no event branch ran — a malformed
	// documents= parameter, which the tab stream fails closed on, could
	// not have been read at all.
	if f.checker.calls != 0 {
		t.Errorf("checker called %d times, want 0: the comments stream verifies no tree", f.checker.calls)
	}

	// A document-narrowed token is never cached.
	stored, err := f.sessions.Get(f.session.ID)
	if err != nil {
		t.Fatalf("sessions.Get error = %v, want nil", err)
	}
	if stored.APIToken != "" {
		t.Errorf("session APIToken = %q, want the comments token not cached", stored.APIToken)
	}
}

// TestTokenSourceKeepsTreeVerificationForOtherDocumentPaths pins how
// narrow the special case is: with the same non-tree document, every
// other document-addressed path still takes the tree-verified branch and
// is refused — only the exact /comments/events suffix skips it.
func TestTokenSourceKeepsTreeVerificationForOtherDocumentPaths(t *testing.T) {
	for name, path := range map[string]string{
		"the comments collection": "/api/documents/" + testDocumentID + "/comments",
		"below the stream suffix": "/api/documents/" + testDocumentID + "/comments/events/extra",
		"the document itself":     "/api/documents/" + testDocumentID,
	} {
		t.Run(name, func(t *testing.T) {
			f := newTokenSourceFixture(t)
			f.checker.err = flowdoc.ErrNotTree
			source := f.source("default", token.RoleOwner)

			r := httptest.NewRequest(http.MethodGet, path, nil)
			r.AddCookie(&http.Cookie{Name: "flowdoc_sid", Value: f.session.ID})
			got, err := source(context.Background(), r)
			if got != "" {
				t.Errorf("token = %q, want no token", got)
			}
			if !errors.Is(err, proxy.ErrForbidden) {
				t.Errorf("error = %v, want proxy.ErrForbidden", err)
			}
			// The tree-verified branch ran: metadata was asked once and
			// refused the non-tree document.
			if f.checker.calls != 1 {
				t.Errorf("checker called %d times, want 1: the tree-verified branch must still run", f.checker.calls)
			}
		})
	}
}

// TestTokenSourceEventGrantFailsClosedForASectionOutsideScope pins that a
// section content document resolving to a tree outside the configured bucket
// refuses the whole tab stream; the authorizer never widens it.
func TestTokenSourceEventGrantFailsClosedForASectionOutsideScope(t *testing.T) {
	const contentID = "123e4567-e89b-42d3-a456-426614174004"
	f := newTokenSourceFixture(t)
	checker := &mapMetadataChecker{metadata: map[string]flowdoc.TreeMetadata{
		contentID: {
			ID: testDocumentID, Bucket: "acme", Key: "trees/spec", Kind: "tree",
			ContentDocumentID: contentID,
		},
	}}
	source := NewSessionTokenSource(f.sessions, f.issuer, checker, f.authorizer, f.pdfStore, "", "default", token.RoleOwner, nil)
	got, err := source(context.Background(), f.eventsRequest("documents="+contentID))
	if got != "" {
		t.Errorf("token = %q, want no token", got)
	}
	if !errors.Is(err, proxy.ErrForbidden) {
		t.Errorf("error = %v, want proxy.ErrForbidden", err)
	}
	// A normal tree in the same stream does not rescue the out-of-scope
	// section: the tab stream is all-or-nothing.
	inScope := &mapMetadataChecker{metadata: map[string]flowdoc.TreeMetadata{
		testDocumentID: eventTreeMetadata(testDocumentID),
		contentID: {
			ID: testDocumentID, Bucket: "acme", Key: "trees/spec", Kind: "tree",
			ContentDocumentID: contentID,
		},
	}}
	mixedSource := NewSessionTokenSource(f.sessions, f.issuer, inScope, f.authorizer, f.pdfStore, "", "default", token.RoleOwner, nil)
	mixed, mixedErr := mixedSource(context.Background(), f.eventsRequest("documents="+testDocumentID+","+contentID))
	if mixed != "" || !errors.Is(mixedErr, proxy.ErrForbidden) {
		t.Errorf("mixed stream: token/error = %q/%v, want empty/proxy.ErrForbidden", mixed, mixedErr)
	}
}

// TestTokenSourceStandalonePdfRoleMatrix pins local-first resolution and the
// least-privilege standalone grant for every supported method.
func TestTokenSourceStandalonePdfRoleMatrix(t *testing.T) {
	for _, tc := range []struct {
		name   string
		method string
		path   string
		role   string
	}{
		{name: "GET assets never gets write", method: http.MethodGet, path: "/assets", role: token.RoleViewer},
		{name: "HEAD assets never gets write", method: http.MethodHead, path: "/assets/pdf", role: token.RoleViewer},
		{name: "GET asset annotations", method: http.MethodGet, path: "/assets/pdf/annotations", role: token.RoleViewer},
		{name: "POST asset upload", method: http.MethodPost, path: "/assets", role: token.RoleEditor},
		{name: "DELETE asset", method: http.MethodDelete, path: "/assets/pdf", role: token.RoleEditor},
		{name: "POST asset annotation", method: http.MethodPost, path: "/assets/pdf/annotations", role: token.RoleCommenter},
		{name: "POST comment", method: http.MethodPost, path: "/comments", role: token.RoleCommenter},
		{name: "PATCH comments", method: http.MethodPatch, path: "/comments/thread-1", role: token.RoleCommenter},
		{name: "DELETE asset annotation", method: http.MethodDelete, path: "/assets/pdf/annotations/annotation-1", role: token.RoleCommenter},
	} {
		for _, memberRole := range []string{"owner", "member"} {
			t.Run(tc.name+"/"+memberRole, func(t *testing.T) {
				f := newTokenSourceFixture(t)
				f.checker.err = flowdoc.ErrNotTree
				store := newPdfDocumentStoreFake()
				store.add(pdfTestDocumentID, "ada@example.com", memberRole, "Standalone", time.Now())
				f.pdfStore = store
				r := httptest.NewRequest(tc.method, "/api/documents/"+pdfTestDocumentID+tc.path, nil)
				r.AddCookie(&http.Cookie{Name: "flowdoc_sid", Value: f.session.ID})

				got, err := f.source("default", token.RoleOwner)(context.Background(), r)

				if err != nil {
					t.Fatalf("source error = %v, want nil", err)
				}
				claims := verifyToken(t, f, got)
				if claims.Role != tc.role || claims.Doc != pdfTestDocumentID {
					t.Errorf("role/doc = %q/%q, want %q/%q", claims.Role, claims.Doc, tc.role, pdfTestDocumentID)
				}
				if claims.Bucket != "default" || claims.Prefix != "" {
					t.Errorf("bucket/prefix = %q/%q, want default and no prefix", claims.Bucket, claims.Prefix)
				}
				if len(claims.TreeGrants) != 0 {
					t.Errorf("treeGrants = %+v, want none for a standalone document", claims.TreeGrants)
				}
				if f.checker.calls != 0 {
					t.Errorf("metadata calls = %d, want zero for a locally authorized standalone PDF", f.checker.calls)
				}
				stored, getErr := f.sessions.Get(f.session.ID)
				if getErr != nil {
					t.Fatal(getErr)
				}
				if stored.APIToken != "" {
					t.Error("standalone document token was cached")
				}
			})
		}
	}
}

// TestTokenSourceStandaloneUnknownMethodIsForbidden prevents an unsupported
// method from inheriting either comment or asset-write capability.
func TestTokenSourceStandaloneUnknownMethodIsForbidden(t *testing.T) {
	f := newTokenSourceFixture(t)
	store := newPdfDocumentStoreFake()
	store.add(pdfTestDocumentID, "ada@example.com", "member", "Standalone", time.Now())
	f.pdfStore = store
	r := httptest.NewRequest(http.MethodPut, "/api/documents/"+pdfTestDocumentID+"/assets", nil)
	r.AddCookie(&http.Cookie{Name: "flowdoc_sid", Value: f.session.ID})

	got, err := f.source("default", token.RoleOwner)(context.Background(), r)
	if got != "" || !errors.Is(err, proxy.ErrForbidden) {
		t.Errorf("token/error = %q/%v, want empty/proxy.ErrForbidden", got, err)
	}
	if f.checker.calls != 0 {
		t.Errorf("metadata calls = %d, want zero after local method refusal", f.checker.calls)
	}
}

// TestTokenSourceTreeDocumentKeepsTreeGrantOnStandaloneCapablePath proves a
// document without a PDF row falls through to the existing tree authorizer.
func TestTokenSourceTreeDocumentKeepsTreeGrantOnStandaloneCapablePath(t *testing.T) {
	f := newTokenSourceFixture(t)
	store := newPdfDocumentStoreFake()
	f.pdfStore = store
	r := httptest.NewRequest(http.MethodPost, "/api/documents/"+testDocumentID+"/annotations", nil)
	r.AddCookie(&http.Cookie{Name: "flowdoc_sid", Value: f.session.ID})

	got, err := f.source("default", token.RoleOwner)(context.Background(), r)
	if err != nil {
		t.Fatalf("source error = %v, want nil", err)
	}
	claims := verifyToken(t, f, got)
	want := token.TreeGrant{TreeID: testDocumentID, Bucket: "default", Prefix: "", Role: token.RoleOwner}
	if claims.Role != token.RoleOwner || len(claims.TreeGrants) != 1 || claims.TreeGrants[0] != want {
		t.Errorf("role/grants = %q/%+v, want owner/%+v", claims.Role, claims.TreeGrants, want)
	}
	if store.roleCalls != 1 || f.checker.calls != 1 {
		t.Errorf("PDF membership/metadata calls = %d/%d, want one local miss then one tree check", store.roleCalls, f.checker.calls)
	}
}

// TestTokenSourceStandalonePdfNonMemberIsNotFound proves a known standalone
// document cannot mint for another person or be distinguished from an unknown
// document by an upstream verdict.
func TestTokenSourceStandalonePdfNonMemberIsNotFound(t *testing.T) {
	f := newTokenSourceFixture(t)
	f.checker.err = flowdoc.ErrNotTree
	store := newPdfDocumentStoreFake()
	store.add(pdfTestDocumentID, "grace@example.com", "owner", "Private", time.Now())
	f.pdfStore = store
	r := httptest.NewRequest(http.MethodGet, "/api/documents/"+pdfTestDocumentID+"/assets", nil)
	r.AddCookie(&http.Cookie{Name: "flowdoc_sid", Value: f.session.ID})

	got, err := f.source("default", token.RoleOwner)(context.Background(), r)
	if got != "" || !errors.Is(err, proxy.ErrNotFound) {
		t.Errorf("token/error = %q/%v, want empty/proxy.ErrNotFound", got, err)
	}
	if f.checker.calls != 0 || store.roleCalls != 1 {
		t.Errorf("metadata/membership calls = %d/%d, want 0/1 and no forwarded request", f.checker.calls, store.roleCalls)
	}
}

// TestTokenSourceUnknownStandaloneDocumentIsNotFound checks the local miss
// falls through to the existing tree metadata path, which returns the same 404
// verdict as a non-member of a known standalone document.
func TestTokenSourceUnknownStandaloneDocumentIsNotFound(t *testing.T) {
	f := newTokenSourceFixture(t)
	f.checker.err = flowdoc.ErrNotFound
	store := newPdfDocumentStoreFake()
	f.pdfStore = store
	r := httptest.NewRequest(http.MethodGet, "/api/documents/"+pdfTestDocumentID+"/assets", nil)
	r.AddCookie(&http.Cookie{Name: "flowdoc_sid", Value: f.session.ID})

	got, err := f.source("default", token.RoleOwner)(context.Background(), r)
	if got != "" || !errors.Is(err, proxy.ErrNotFound) {
		t.Errorf("token/error = %q/%v, want empty/proxy.ErrNotFound", got, err)
	}
	if store.roleCalls != 1 || f.checker.calls != 1 {
		t.Errorf("membership/metadata calls = %d/%d, want one local miss then one tree check", store.roleCalls, f.checker.calls)
	}
}

// TestTokenSourceStandaloneStoreFailureIsUpstream fails closed without using
// a tree/legacy path to bypass an app-DB outage.
func TestTokenSourceStandaloneStoreFailureIsUpstream(t *testing.T) {
	f := newTokenSourceFixture(t)
	f.checker.err = flowdoc.ErrNotTree
	store := newPdfDocumentStoreFake()
	store.roleErr = errors.New("database unavailable")
	f.pdfStore = store
	r := httptest.NewRequest(http.MethodGet, "/api/documents/"+pdfTestDocumentID+"/assets", nil)
	r.AddCookie(&http.Cookie{Name: "flowdoc_sid", Value: f.session.ID})

	got, err := f.source("default", token.RoleOwner)(context.Background(), r)
	if got != "" || !errors.Is(err, proxy.ErrUpstream) {
		t.Errorf("token/error = %q/%v, want empty/proxy.ErrUpstream", got, err)
	}
	if f.checker.calls != 0 {
		t.Errorf("metadata calls = %d, want zero after the local store failure", f.checker.calls)
	}
}

// TestTokenSourceStandaloneCommentsEventsChecksMembership keeps the existing
// viewer credential for members but hides known standalone documents from
// non-members with the same 404 used for unknown documents.
func TestTokenSourceStandaloneCommentsEventsChecksMembership(t *testing.T) {
	for _, tc := range []struct {
		name      string
		personID  string
		wantError error
	}{
		{name: "member", personID: "ada@example.com"},
		{name: "non-member", personID: "grace@example.com", wantError: proxy.ErrNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newTokenSourceFixture(t)
			store := newPdfDocumentStoreFake()
			store.add(pdfTestDocumentID, tc.personID, "owner", "Standalone", time.Now())
			f.pdfStore = store

			got, err := f.source("default", token.RoleOwner)(context.Background(), f.commentsEventsRequest(pdfTestDocumentID, ""))
			if tc.wantError != nil {
				if got != "" || !errors.Is(err, tc.wantError) {
					t.Fatalf("token/error = %q/%v, want empty/%v", got, err, tc.wantError)
				}
			} else {
				if err != nil {
					t.Fatalf("source error = %v, want nil", err)
				}
				claims := verifyToken(t, f, got)
				if claims.Role != token.RoleViewer || claims.Doc != pdfTestDocumentID || len(claims.TreeGrants) != 0 {
					t.Errorf("role/doc/grants = %q/%q/%+v, want viewer/%s/none", claims.Role, claims.Doc, claims.TreeGrants, pdfTestDocumentID)
				}
			}
			if f.checker.calls != 0 || store.roleCalls != 1 {
				t.Errorf("metadata/membership calls = %d/%d, want 0/1", f.checker.calls, store.roleCalls)
			}
		})
	}
}

// TestTokenSourceTreeCommentsEventsUnchanged proves an empty PDF lookup leaves
// the pre-existing comments-events credential and metadata behavior untouched.
func TestTokenSourceTreeCommentsEventsUnchanged(t *testing.T) {
	f := newTokenSourceFixture(t)
	store := newPdfDocumentStoreFake()
	f.pdfStore = store

	got, err := f.source("default", token.RoleOwner)(context.Background(), f.commentsEventsRequest(testDocumentID, ""))
	if err != nil {
		t.Fatalf("source error = %v, want nil", err)
	}
	claims := verifyToken(t, f, got)
	if claims.Role != token.RoleViewer || claims.Doc != testDocumentID || len(claims.TreeGrants) != 0 {
		t.Errorf("role/doc/grants = %q/%q/%+v, want viewer/%s/none", claims.Role, claims.Doc, claims.TreeGrants, testDocumentID)
	}
	if store.roleCalls != 1 || f.checker.calls != 0 {
		t.Errorf("membership/metadata calls = %d/%d, want one local miss and no metadata call", store.roleCalls, f.checker.calls)
	}
}

// TestTokenSourceStandaloneFallbackDoesNotMintForOtherPaths keeps document
// roots, move, and arbitrary descendants on the tree-only authorization path.
func TestTokenSourceStandaloneFallbackDoesNotMintForOtherPaths(t *testing.T) {
	for _, suffix := range []string{"", "/move", "/tree/metadata"} {
		t.Run(suffix, func(t *testing.T) {
			f := newTokenSourceFixture(t)
			f.checker.err = flowdoc.ErrNotTree
			store := newPdfDocumentStoreFake()
			store.add(pdfTestDocumentID, "ada@example.com", "owner", "Standalone", time.Now())
			f.pdfStore = store
			r := httptest.NewRequest(http.MethodPost, "/api/documents/"+pdfTestDocumentID+suffix, nil)
			r.AddCookie(&http.Cookie{Name: "flowdoc_sid", Value: f.session.ID})

			got, err := f.source("default", token.RoleOwner)(context.Background(), r)
			if got != "" || !errors.Is(err, proxy.ErrForbidden) {
				t.Errorf("token/error = %q/%v, want empty/proxy.ErrForbidden", got, err)
			}
		})
	}
}

// TestTokenSourceNeverReusesStandaloneTokenForAnotherDocument seeds the
// ordinary cache with document A's token, then proves document B still gets
// its own membership check and document narrowing.
func TestTokenSourceNeverReusesStandaloneTokenForAnotherDocument(t *testing.T) {
	const secondDocumentID = "123e4567-e89b-42d3-a456-4266141740b2"
	f := newTokenSourceFixture(t)
	f.checker.err = flowdoc.ErrNotTree
	store := newPdfDocumentStoreFake()
	store.add(pdfTestDocumentID, "ada@example.com", "owner", "First", time.Now())
	store.add(secondDocumentID, "ada@example.com", "owner", "Second", time.Now())
	f.pdfStore = store
	source := f.source("default", token.RoleOwner)
	request := func(documentID string) *http.Request {
		r := httptest.NewRequest(http.MethodGet, "/api/documents/"+documentID+"/assets", nil)
		r.AddCookie(&http.Cookie{Name: "flowdoc_sid", Value: f.session.ID})
		return r
	}
	first, err := source(context.Background(), request(pdfTestDocumentID))
	if err != nil {
		t.Fatalf("first source error = %v, want nil", err)
	}
	sess, err := f.sessions.Get(f.session.ID)
	if err != nil {
		t.Fatal(err)
	}
	sess.APIToken = first
	sess.APIExpiry = time.Now().Add(5 * time.Minute)
	if err := f.sessions.Update(sess); err != nil {
		t.Fatal(err)
	}

	second, err := source(context.Background(), request(secondDocumentID))
	if err != nil {
		t.Fatalf("second source error = %v, want nil", err)
	}
	if second == first {
		t.Fatal("second document reused the first document's cached token")
	}
	claims := verifyToken(t, f, second)
	if claims.Doc != secondDocumentID {
		t.Errorf("second token doc = %q, want %q", claims.Doc, secondDocumentID)
	}
	if f.checker.calls != 0 {
		t.Errorf("metadata calls = %d, want zero for two locally authorized documents", f.checker.calls)
	}
}
