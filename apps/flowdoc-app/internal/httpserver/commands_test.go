package httpserver

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/appdb"
)

var commandsTestNow = time.Date(2026, 12, 10, 1, 30, 0, 0, time.FixedZone("UTC+2", 2*60*60))

func TestCommandsReturnsRenderedCommands(t *testing.T) {
	f := newBFFHandlerFixture(commandsTestNow)
	f.store.commandsResult = []appdb.Command{{
		ID: "insert-date", Label: "Insert date", Hint: "Today",
		Keywords: []string{"date", "today"},
		Template: "Date: {{today}}; user: {{user}}; preserve {{tomorrow}}",
	}}
	handler := NewCommandsHandler(f.sessions, "", f.store, f.clock)
	rec := httptest.NewRecorder()

	handler.ServeHTTP(rec, f.request(http.MethodGet, "/bff/commands", true))

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %q", rec.Code, rec.Body.String())
	}
	wantBody := `{"commands":[{"id":"insert-date","label":"Insert date","hint":"Today","keywords":["date","today"],"text":"Date: 2026-12-09; user: Ada Lovelace; preserve {{tomorrow}}"}]}`
	if got := rec.Body.String(); got != wantBody {
		t.Errorf("body = %q, want %q", got, wantBody)
	}
	if f.store.commandsCalls != 1 {
		t.Errorf("ListCommands calls = %d, want 1", f.store.commandsCalls)
	}
}

func TestCommandsRenderTemplateExactly(t *testing.T) {
	got := renderCommandTemplate("{{today}}|{{user}}|{{today}}|{{tomorrow}}|{{ user }}", "Ada", commandsTestNow)
	want := "2026-12-09|Ada|2026-12-09|{{tomorrow}}|{{ user }}"
	if got != want {
		t.Errorf("renderCommandTemplate = %q, want %q", got, want)
	}
}

func TestCommandsRequiresLiveSession(t *testing.T) {
	f := newBFFHandlerFixture(commandsTestNow)
	handler := NewCommandsHandler(f.sessions, "", f.store, f.clock)
	rec := httptest.NewRecorder()

	handler.ServeHTTP(rec, f.request(http.MethodGet, "/bff/commands", false))

	assertJSONError(t, rec, http.StatusUnauthorized)
	if f.store.commandsCalls != 0 {
		t.Errorf("ListCommands calls = %d, want 0", f.store.commandsCalls)
	}
}

func TestCommandsStoreFailureIsBadGateway(t *testing.T) {
	f := newBFFHandlerFixture(commandsTestNow)
	f.store.commandsErr = errors.New("database unavailable")
	handler := NewCommandsHandler(f.sessions, "", f.store, f.clock)
	rec := httptest.NewRecorder()

	handler.ServeHTTP(rec, f.request(http.MethodGet, "/bff/commands", true))

	assertJSONError(t, rec, http.StatusBadGateway)
}

func TestCommandsNilStoreIsUnavailable(t *testing.T) {
	f := newBFFHandlerFixture(commandsTestNow)
	handler := NewCommandsHandler(f.sessions, "", nil, f.clock)
	rec := httptest.NewRecorder()

	handler.ServeHTTP(rec, f.request(http.MethodGet, "/bff/commands", true))

	assertJSONError(t, rec, http.StatusServiceUnavailable)
}

func TestCommandsRequiresGet(t *testing.T) {
	f := newBFFHandlerFixture(commandsTestNow)
	handler := NewCommandsHandler(f.sessions, "", f.store, f.clock)
	rec := httptest.NewRecorder()

	handler.ServeHTTP(rec, f.request(http.MethodPost, "/bff/commands", true))

	assertJSONError(t, rec, http.StatusMethodNotAllowed)
	if got := rec.Header().Get("Allow"); got != http.MethodGet {
		t.Errorf("Allow = %q, want GET", got)
	}
	if f.store.commandsCalls != 0 {
		t.Errorf("ListCommands calls = %d, want 0", f.store.commandsCalls)
	}
}
