package httpserver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/appdb"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/flowdoc"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/proxy"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/session"
)

const (
	maxPdfDocumentBodyBytes     = 4096
	maxPdfDocumentResponseBytes = 64 << 10
	pdfDocumentRequestTimeout   = 5 * time.Second
)

type pdfDocumentsHandler struct {
	reader     sessionReader
	tokens     proxy.TokenSource
	store      appdb.PdfDocumentStore
	baseURL    string
	httpClient *http.Client
}

func newPdfDocumentsHandler(sessions session.Store, cookieName string, tokens proxy.TokenSource, store appdb.PdfDocumentStore, baseURL string, httpClient *http.Client) http.Handler {
	if httpClient == nil {
		httpClient = &http.Client{Timeout: pdfDocumentRequestTimeout}
	}
	return &pdfDocumentsHandler{
		reader:     newSessionReader(sessions, cookieName, time.Now),
		tokens:     tokens,
		store:      store,
		baseURL:    strings.TrimRight(baseURL, "/"),
		httpClient: httpClient,
	}
}

func (h *pdfDocumentsHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodPost:
		h.create(w, r)
	case http.MethodGet:
		h.list(w, r)
	default:
		w.Header().Set("Allow", "GET, POST")
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

type pdfDocumentResponse struct {
	ID        string    `json:"id"`
	Title     string    `json:"title"`
	CreatedAt time.Time `json:"createdAt,omitempty"`
}

type pdfDocumentCreateResponse struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

func (h *pdfDocumentsHandler) create(w http.ResponseWriter, r *http.Request) {
	sess, err := h.reader.read(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "session required")
		return
	}
	var input struct {
		Title string `json:"title"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxPdfDocumentBodyBytes))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&input); err != nil {
		writeError(w, http.StatusBadRequest, "invalid pdf document request")
		return
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "invalid pdf document request")
		return
	}
	input.Title = strings.TrimSpace(input.Title)
	if input.Title == "" {
		writeError(w, http.StatusBadRequest, "title is required")
		return
	}
	apiToken, err := h.nodeToken(r)
	if err != nil {
		writePdfTokenError(w, err)
		return
	}
	created, err := h.createNodeDocument(r.Context(), apiToken, input.Title)
	if err != nil {
		writeError(w, http.StatusBadGateway, "pdf document creation failed")
		return
	}
	if !flowdoc.ValidDocumentID(created.ID) || strings.TrimSpace(created.Title) == "" {
		writeError(w, http.StatusBadGateway, "pdf document creation returned an invalid response")
		return
	}
	creator := personFromSession(sess)
	if err := h.store.CreatePdfDocument(r.Context(), created.ID, created.Title, creator); err != nil {
		// The Node document already exists. Remove it with the same
		// server-minted credential; if that fails, name the orphan for
		// operational cleanup rather than pretending creation succeeded.
		if cleanupErr := h.deleteNodeDocument(r.Context(), apiToken, created.ID); cleanupErr != nil {
			writeError(w, http.StatusInternalServerError, "pdf document recording failed; orphan cleanup required for "+created.ID)
			return
		}
		writeError(w, http.StatusInternalServerError, "pdf document recording failed")
		return
	}
	writeJSONStatus(w, http.StatusCreated, pdfDocumentCreateResponse{ID: created.ID, Title: created.Title})
}

func (h *pdfDocumentsHandler) list(w http.ResponseWriter, r *http.Request) {
	sess, err := h.reader.read(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "session required")
		return
	}
	rows, err := h.store.ListPdfDocuments(r.Context(), personFromSession(sess).ID)
	if err != nil {
		writeError(w, http.StatusBadGateway, "pdf document listing failed")
		return
	}
	documents := make([]pdfDocumentResponse, len(rows))
	for index, row := range rows {
		documents[index] = pdfDocumentResponse{ID: row.ID, Title: row.Title, CreatedAt: row.CreatedAt}
	}
	writeJSON(w, struct {
		Documents []pdfDocumentResponse `json:"documents"`
	}{Documents: documents})
}

func (h *pdfDocumentsHandler) nodeToken(r *http.Request) (string, error) {
	nodeRequest := r.Clone(r.Context())
	nodeRequest.URL.Path = "/api/pdf-documents"
	nodeRequest.RequestURI = "/api/pdf-documents"
	return h.tokens(r.Context(), nodeRequest)
}

func writePdfTokenError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, proxy.ErrUnauthenticated):
		writeError(w, http.StatusUnauthorized, "session required")
	case errors.Is(err, proxy.ErrForbidden):
		writeError(w, http.StatusForbidden, "document access forbidden")
	case errors.Is(err, proxy.ErrNotFound):
		writeError(w, http.StatusNotFound, "document not found")
	default:
		writeError(w, http.StatusBadGateway, "api token unavailable")
	}
}

func (h *pdfDocumentsHandler) createNodeDocument(ctx context.Context, apiToken, title string) (pdfDocumentCreateResponse, error) {
	payload, err := json.Marshal(struct {
		Title string `json:"title"`
	}{Title: title})
	if err != nil {
		return pdfDocumentCreateResponse{}, fmt.Errorf("encode pdf document create: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, h.baseURL+"/api/pdf-documents", bytes.NewReader(payload))
	if err != nil {
		return pdfDocumentCreateResponse{}, fmt.Errorf("build pdf document create: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+apiToken)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	resp, err := h.httpClient.Do(req)
	if err != nil {
		return pdfDocumentCreateResponse{}, fmt.Errorf("create pdf document upstream: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxPdfDocumentResponseBytes))
		return pdfDocumentCreateResponse{}, fmt.Errorf("create pdf document returned status %d", resp.StatusCode)
	}
	var created pdfDocumentCreateResponse
	decoder := json.NewDecoder(io.LimitReader(resp.Body, maxPdfDocumentResponseBytes))
	if err := decoder.Decode(&created); err != nil {
		return pdfDocumentCreateResponse{}, fmt.Errorf("decode pdf document create: %w", err)
	}
	return created, nil
}

func (h *pdfDocumentsHandler) deleteNodeDocument(ctx context.Context, apiToken, documentID string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, h.baseURL+"/api/documents/"+documentID, nil)
	if err != nil {
		return fmt.Errorf("build pdf document cleanup: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+apiToken)
	resp, err := h.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("delete pdf document orphan: %w", err)
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxPdfDocumentResponseBytes))
	if (resp.StatusCode < 200 || resp.StatusCode >= 300) && resp.StatusCode != http.StatusNotFound {
		return fmt.Errorf("delete pdf document orphan returned status %d", resp.StatusCode)
	}
	return nil
}
