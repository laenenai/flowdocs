package httpserver

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/appdb"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/flowdoc"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/proxy"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/session"
)

var (
	errAccessUnauthenticated = errors.New("bff access: unauthenticated")
	errDocumentNotFound      = errors.New("bff access: document not found")
	errDocumentForbidden     = errors.New("bff access: document forbidden")
	errAccessUnavailable     = errors.New("bff access: unavailable")
)

type sessionReader struct {
	sessions   session.Store
	cookieName string
	now        func() time.Time
}

func newSessionReader(sessions session.Store, cookieName string, now func() time.Time) sessionReader {
	if cookieName == "" {
		cookieName = defaultSessionCookieName
	}
	return sessionReader{sessions: sessions, cookieName: cookieName, now: now}
}

func (s sessionReader) read(r *http.Request) (session.Session, error) {
	cookie, err := r.Cookie(s.cookieName)
	if err != nil {
		return session.Session{}, errAccessUnauthenticated
	}
	sess, err := s.sessions.Get(cookie.Value)
	if err != nil || !clock(s.now).Before(sess.ExpiresAt) {
		return session.Session{}, errAccessUnauthenticated
	}
	return sess, nil
}

type documentAccess struct {
	reader  sessionReader
	tokens  proxy.TokenSource
	checker flowdoc.TreeMetadataChecker
}

func newDocumentAccess(sessions session.Store, tokens proxy.TokenSource, checker flowdoc.TreeMetadataChecker, cookieName string, now func() time.Time) documentAccess {
	return documentAccess{
		reader:  newSessionReader(sessions, cookieName, now),
		tokens:  tokens,
		checker: checker,
	}
}

func (a documentAccess) requireRead(ctx context.Context, r *http.Request, documentID string) (session.Session, error) {
	sess, err := a.reader.read(r)
	if err != nil {
		return session.Session{}, err
	}
	apiToken, err := a.tokens(ctx, r)
	if err != nil {
		if errors.Is(err, proxy.ErrUnauthenticated) {
			return session.Session{}, errAccessUnauthenticated
		}
		return session.Session{}, errAccessUnavailable
	}
	if _, err := a.checker.Metadata(ctx, apiToken, documentID); err != nil {
		switch {
		case errors.Is(err, flowdoc.ErrNotFound):
			return session.Session{}, errDocumentNotFound
		case errors.Is(err, flowdoc.ErrForbidden), errors.Is(err, flowdoc.ErrNotTree):
			return session.Session{}, errDocumentForbidden
		default:
			return session.Session{}, errAccessUnavailable
		}
	}
	return sess, nil
}

func personFromSession(sess session.Session) appdb.Person {
	id := strings.ToLower(strings.TrimSpace(sess.Identity.Email))
	if id == "" {
		id = sess.Identity.ID
	}
	label := sess.Identity.Name
	if label == "" {
		label = id
	}
	return appdb.Person{ID: id, Label: label}
}

func writeError(w http.ResponseWriter, status int, message string) {
	payload, _ := json.Marshal(struct {
		Error string `json:"error"`
	}{Error: message})
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(payload)
}
