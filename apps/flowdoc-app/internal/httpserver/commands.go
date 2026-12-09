package httpserver

import (
	"net/http"
	"strings"
	"time"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/appdb"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/session"
)

type commandResponse struct {
	ID       string   `json:"id"`
	Label    string   `json:"label"`
	Hint     string   `json:"hint"`
	Keywords []string `json:"keywords"`
	Text     string   `json:"text"`
}

func NewCommandsHandler(sessions session.Store, cookieName string, store appdb.Store, now func() time.Time) http.HandlerFunc {
	reader := newSessionReader(sessions, cookieName, now)
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			writeError(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		sess, err := reader.read(r)
		if err != nil {
			writeError(w, http.StatusUnauthorized, "session required")
			return
		}
		if store == nil {
			writeError(w, http.StatusServiceUnavailable, "commands store unavailable")
			return
		}
		rows, err := store.ListCommands(r.Context())
		if err != nil {
			writeError(w, http.StatusBadGateway, "command listing failed")
			return
		}
		renderedAt := clock(now)
		commands := make([]commandResponse, len(rows))
		for i, row := range rows {
			commands[i] = commandResponse{
				ID:       row.ID,
				Label:    row.Label,
				Hint:     row.Hint,
				Keywords: append([]string{}, row.Keywords...),
				Text:     renderCommandTemplate(row.Template, sess.Identity.Name, renderedAt),
			}
		}
		writeJSON(w, struct {
			Commands []commandResponse `json:"commands"`
		}{Commands: commands})
	}
}

func renderCommandTemplate(template, userName string, now time.Time) string {
	return strings.NewReplacer(
		"{{today}}", now.UTC().Format("2006-01-02"),
		"{{user}}", userName,
	).Replace(template)
}
