package httpserver

import (
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/appdb"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/session"
)

type personResponse struct {
	ID     string `json:"id"`
	Label  string `json:"label"`
	Detail string `json:"detail"`
}

func NewPeopleHandler(sessions session.Store, cookieName string, store appdb.Store, now func() time.Time) http.HandlerFunc {
	reader := newSessionReader(sessions, cookieName, now)
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			writeError(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		if _, err := reader.read(r); err != nil {
			writeError(w, http.StatusUnauthorized, "session required")
			return
		}
		if store == nil {
			writeError(w, http.StatusServiceUnavailable, "people store unavailable")
			return
		}
		query := strings.TrimSpace(r.URL.Query().Get("q"))
		if utf8.RuneCountInString(query) > 100 {
			writeError(w, http.StatusBadRequest, "query exceeds 100 characters")
			return
		}
		rows, err := store.SearchPeople(r.Context(), query, 20)
		if err != nil {
			writeError(w, http.StatusBadGateway, "people search failed")
			return
		}
		people := make([]personResponse, len(rows))
		for i, row := range rows {
			people[i] = personResponse{ID: row.ID, Label: row.Label, Detail: row.Detail}
		}
		writeJSON(w, struct {
			People []personResponse `json:"people"`
		}{People: people})
	}
}
