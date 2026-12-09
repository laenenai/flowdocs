package httpserver

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/appdb"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/flowdoc"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/session"
)

const maxMemberAddBodyBytes = 4096

type membersHandler struct {
	access documentAccess
	store  appdb.Store
}

func NewMembersHandler(access documentAccess, store appdb.Store) *membersHandler {
	return &membersHandler{access: access, store: store}
}

type memberResponse struct {
	PersonID string    `json:"personId"`
	Label    string    `json:"label"`
	Detail   string    `json:"detail"`
	Role     string    `json:"role"`
	AddedAt  time.Time `json:"addedAt"`
}

func memberResponses(members []appdb.Member) []memberResponse {
	response := make([]memberResponse, len(members))
	for i, member := range members {
		response[i] = memberResponse{
			PersonID: member.PersonID,
			Label:    member.Label,
			Detail:   member.Detail,
			Role:     member.Role,
			AddedAt:  member.AddedAt,
		}
	}
	return response
}

func (h *membersHandler) authorize(w http.ResponseWriter, r *http.Request, method string) (session.Session, string, bool) {
	if r.Method != method {
		w.Header().Set("Allow", method)
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return session.Session{}, "", false
	}
	documentID := r.PathValue("id")
	if !flowdoc.ValidDocumentID(documentID) {
		writeError(w, http.StatusBadRequest, "document id must be a UUID")
		return session.Session{}, "", false
	}
	sess, err := h.access.requireRead(r.Context(), r, documentID)
	if err != nil {
		switch {
		case errors.Is(err, errAccessUnauthenticated):
			writeError(w, http.StatusUnauthorized, "session required")
		case errors.Is(err, errDocumentForbidden):
			writeError(w, http.StatusForbidden, "document access forbidden")
		case errors.Is(err, errDocumentNotFound):
			writeError(w, http.StatusNotFound, "document not found")
		default:
			writeError(w, http.StatusBadGateway, "document access unavailable")
		}
		return session.Session{}, "", false
	}
	if h.store == nil {
		writeError(w, http.StatusServiceUnavailable, "members store unavailable")
		return session.Session{}, "", false
	}
	return sess, documentID, true
}

func (h *membersHandler) Bootstrap(w http.ResponseWriter, r *http.Request) {
	sess, documentID, ok := h.authorize(w, r, http.MethodPost)
	if !ok {
		return
	}
	members, canManage, err := h.store.BootstrapMembership(r.Context(), documentID, personFromSession(sess))
	if err != nil {
		writeError(w, http.StatusBadGateway, "membership bootstrap failed")
		return
	}
	writeJSON(w, struct {
		Members   []memberResponse `json:"members"`
		CanManage bool             `json:"canManage"`
	}{Members: memberResponses(members), CanManage: canManage})
}

func (h *membersHandler) List(w http.ResponseWriter, r *http.Request) {
	sess, documentID, ok := h.authorize(w, r, http.MethodGet)
	if !ok {
		return
	}
	members, err := h.store.ListMembers(r.Context(), documentID)
	if err != nil {
		writeError(w, http.StatusBadGateway, "member listing failed")
		return
	}
	caller := personFromSession(sess)
	role, present, err := h.store.GetMemberRole(r.Context(), documentID, caller.ID)
	if err != nil {
		writeError(w, http.StatusBadGateway, "member role lookup failed")
		return
	}
	writeJSON(w, struct {
		Members   []memberResponse `json:"members"`
		CanManage bool             `json:"canManage"`
	}{Members: memberResponses(members), CanManage: present && role == "owner"})
}

func (h *membersHandler) Add(w http.ResponseWriter, r *http.Request) {
	sess, documentID, ok := h.authorize(w, r, http.MethodPost)
	if !ok {
		return
	}
	var input struct {
		PersonID string `json:"personId"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxMemberAddBodyBytes))
	if err := decoder.Decode(&input); err != nil {
		writeError(w, http.StatusBadRequest, "invalid member request")
		return
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "invalid member request")
		return
	}
	personID := strings.TrimSpace(input.PersonID)
	if personID == "" {
		writeError(w, http.StatusBadRequest, "person id is required")
		return
	}
	caller := personFromSession(sess)
	member, err := h.store.AddMember(r.Context(), documentID, caller.ID, personID)
	if err != nil {
		switch {
		case errors.Is(err, appdb.ErrNotOwner):
			writeError(w, http.StatusForbidden, "document owner required")
		case errors.Is(err, appdb.ErrAlreadyMember):
			writeError(w, http.StatusConflict, "person is already a member")
		case errors.Is(err, appdb.ErrPersonNotFound):
			writeError(w, http.StatusNotFound, "person not found")
		default:
			writeError(w, http.StatusBadGateway, "member creation failed")
		}
		return
	}
	writeJSONStatus(w, http.StatusCreated, struct {
		Member memberResponse `json:"member"`
	}{Member: memberResponses([]appdb.Member{member})[0]})
}

func (h *membersHandler) Remove(w http.ResponseWriter, r *http.Request) {
	sess, documentID, ok := h.authorize(w, r, http.MethodDelete)
	if !ok {
		return
	}
	personID := strings.TrimSpace(r.PathValue("personId"))
	if personID == "" {
		writeError(w, http.StatusBadRequest, "person id is required")
		return
	}
	caller := personFromSession(sess)
	if err := h.store.RemoveMember(r.Context(), documentID, caller.ID, personID); err != nil {
		switch {
		case errors.Is(err, appdb.ErrNotOwner):
			writeError(w, http.StatusForbidden, "document owner required")
		case errors.Is(err, appdb.ErrLastOwner):
			writeError(w, http.StatusConflict, "cannot remove the document owner")
		case errors.Is(err, appdb.ErrMemberNotFound):
			writeError(w, http.StatusNotFound, "member not found")
		default:
			writeError(w, http.StatusBadGateway, "member removal failed")
		}
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *membersHandler) Mentions(w http.ResponseWriter, r *http.Request) {
	sess, documentID, ok := h.authorize(w, r, http.MethodGet)
	if !ok {
		return
	}
	caller := personFromSession(sess)
	_, present, err := h.store.GetMemberRole(r.Context(), documentID, caller.ID)
	if err != nil {
		writeError(w, http.StatusBadGateway, "member role lookup failed")
		return
	}
	if !present {
		writeError(w, http.StatusForbidden, "NotAMember")
		return
	}
	query := strings.TrimSpace(r.URL.Query().Get("q"))
	if utf8.RuneCountInString(query) > 100 {
		writeError(w, http.StatusBadRequest, "query exceeds 100 characters")
		return
	}
	rows, err := h.store.SearchMembers(r.Context(), documentID, query, 8)
	if err != nil {
		writeError(w, http.StatusBadGateway, "member search failed")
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

func writeJSONStatus(w http.ResponseWriter, status int, v any) {
	payload, err := json.Marshal(v)
	if err != nil {
		http.Error(w, "json response failed", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(payload)
}
