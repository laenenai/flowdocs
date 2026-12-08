package webassets

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
)

// indexHTML is the app shell the SPA tests expect everywhere a
// client-side route lands: its content is arbitrary, but each test
// compares against exactly this body.
const indexHTML = `<!doctype html><title>FlowDoc</title>`

// appJS is one hashed build file, the kind Vite writes under assets/.
const appJS = `console.log("flowdoc")`

// testBuild is a minimal Vite output: the app shell plus one asset.
var testBuild = fstest.MapFS{
	"index.html":    {Data: []byte(indexHTML)},
	"assets/app.js": {Data: []byte(appJS)},
}

// doGet runs one GET against handler and returns the recorded response.
func doGet(t *testing.T, handler http.Handler, target string) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, target, nil))
	return rec
}

func TestHandlerServesTheAppShellAtTheRoot(t *testing.T) {
	rec := doGet(t, NewHandler(testBuild), "/")

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d; body = %q", rec.Code, http.StatusOK, rec.Body.String())
	}
	if got := rec.Body.String(); got != indexHTML {
		t.Errorf("body = %q, want the index.html content", got)
	}
	if got := rec.Header().Get("Content-Type"); !strings.HasPrefix(got, "text/html") {
		t.Errorf("Content-Type = %q, want text/html", got)
	}
}

func TestHandlerServesBuildFiles(t *testing.T) {
	rec := doGet(t, NewHandler(testBuild), "/assets/app.js")

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d; body = %q", rec.Code, http.StatusOK, rec.Body.String())
	}
	if got := rec.Body.String(); got != appJS {
		t.Errorf("body = %q, want the app.js content", got)
	}
}

// TestHandlerFallsBackToIndexForClientRoutes pins the SPA fallback: a
// path that names no file and carries no extension is a client-side
// route, so it answers the app shell that boots the router — not a 404.
func TestHandlerFallsBackToIndexForClientRoutes(t *testing.T) {
	for _, target := range []string{"/doc/123", "/doc", "/settings/profile"} {
		t.Run(target, func(t *testing.T) {
			rec := doGet(t, NewHandler(testBuild), target)

			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d, want %d; body = %q", rec.Code, http.StatusOK, rec.Body.String())
			}
			if got := rec.Body.String(); got != indexHTML {
				t.Errorf("body = %q, want the index.html fallback", got)
			}
		})
	}
}

// TestHandlerAnswers404ForMissingFilesWithExtensions pins the other
// half of the fallback rule: a path that looks like a file (it has an
// extension) and names no file is a 404, never the app shell — the SPA
// router would loop on a "not found" that answers HTML.
func TestHandlerAnswers404ForMissingFilesWithExtensions(t *testing.T) {
	for _, target := range []string{"/assets/missing.js", "/favicon.ico"} {
		t.Run(target, func(t *testing.T) {
			rec := doGet(t, NewHandler(testBuild), target)

			if rec.Code != http.StatusNotFound {
				t.Errorf("status = %d, want %d", rec.Code, http.StatusNotFound)
			}
			if got := rec.Body.String(); got == indexHTML {
				t.Error("the handler served index.html for a missing file path, want 404")
			}
		})
	}
}

// TestHandlerNeverServesTheAppShellUnderReservedPrefixes pins the
// router's path families: /api, /bff, and /.well-known belong to the
// BFF, not the SPA. Anything that reaches this handler under them —
// including extensionless paths the fallback would otherwise take —
// answers 404, so a misrouted or probing request can never receive the
// app shell (and never a 200 that would mask the routing bug).
func TestHandlerNeverServesTheAppShellUnderReservedPrefixes(t *testing.T) {
	for _, target := range []string{
		"/api",
		"/api/missing",
		"/api/v1/documents",
		"/bff",
		"/bff/session",
		"/bff/anything/at/all",
		"/.well-known",
		"/.well-known/jwks.json",
		"/.well-known/openid-configuration",
	} {
		t.Run(target, func(t *testing.T) {
			rec := doGet(t, NewHandler(testBuild), target)

			if rec.Code != http.StatusNotFound {
				t.Errorf("status = %d, want %d", rec.Code, http.StatusNotFound)
			}
			if got := rec.Body.String(); got == indexHTML {
				t.Error("the handler served the app shell under a reserved prefix, want 404")
			}
		})
	}
}

// TestHandlerWithoutABuildAnswers503WithTheBuildHint pins what a
// developer sees when the SPA has not been built: 503 plus how to make
// the build exist, on the root and on client routes alike.
func TestHandlerWithoutABuildAnswers503WithTheBuildHint(t *testing.T) {
	for _, target := range []string{"/", "/doc/123"} {
		t.Run(target, func(t *testing.T) {
			rec := doGet(t, NewHandler(fstest.MapFS{}), target)

			if rec.Code != http.StatusServiceUnavailable {
				t.Fatalf("status = %d, want %d; body = %q", rec.Code, http.StatusServiceUnavailable, rec.Body.String())
			}
			body := rec.Body.String()
			if !strings.Contains(body, "npm run app:dev") && !strings.Contains(body, "npm run app:build") {
				t.Errorf("body = %q, want a message mentioning npm run app:dev or npm run app:build", body)
			}
		})
	}
}

// TestHandlerWithoutAFSAnswers503 pins the nil wiring: no filesystem at
// all behaves like an absent build rather than a panic.
func TestHandlerWithoutAFSAnswers503(t *testing.T) {
	rec := doGet(t, NewHandler(nil), "/")

	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusServiceUnavailable)
	}
}
