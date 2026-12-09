package flowdoc

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// testDocumentID is a version-4 UUID the FlowDoc API accepts.
const testDocumentID = "123e4567-e89b-42d3-a456-426614174000"

func TestMetadataReturnsTheVerifiedTree(t *testing.T) {
	cases := []struct {
		name string
		body TreeMetadata
	}{
		{
			name: "tree id",
			body: TreeMetadata{
				ID: testDocumentID, Bucket: "default", Key: "trees/spec",
				Kind: "tree", ContentDocumentID: "",
			},
		},
		{
			name: "section content document resolves to its tree",
			body: TreeMetadata{
				ID: testDocumentID, Bucket: "default", Key: ".flowdoc-tree/spec",
				Kind: "tree", ContentDocumentID: "123e4567-e89b-42d3-a456-426614174999",
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(tc.body)
			}))
			defer api.Close()

			client := NewAPIClient(api.URL, nil)
			got, err := client.Metadata(context.Background(), "test-token", testDocumentID)
			if err != nil {
				t.Fatalf("Metadata error = %v, want nil", err)
			}
			if got != tc.body {
				t.Errorf("Metadata = %+v, want %+v", got, tc.body)
			}
		})
	}
}

func TestMetadataMapsNotFound(t *testing.T) {
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "no such document", http.StatusNotFound)
	}))
	defer api.Close()

	client := NewAPIClient(api.URL, nil)
	if _, err := client.Metadata(context.Background(), "test-token", testDocumentID); !errors.Is(err, ErrNotFound) {
		t.Errorf("Metadata error = %v, want ErrNotFound", err)
	}
}

func TestMetadataMapsRefusedToken(t *testing.T) {
	for name, status := range map[string]int{
		"401 unauthenticated": http.StatusUnauthorized,
		"403 forbidden":       http.StatusForbidden,
	} {
		t.Run(name, func(t *testing.T) {
			api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(status)
			}))
			defer api.Close()

			client := NewAPIClient(api.URL, nil)
			if _, err := client.Metadata(context.Background(), "test-token", testDocumentID); !errors.Is(err, ErrForbidden) {
				t.Errorf("Metadata error = %v, want ErrForbidden", err)
			}
		})
	}
}

func TestMetadataRejectsANonTree(t *testing.T) {
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"` + testDocumentID + `","bucket":"default","key":"doc","kind":"document","contentDocumentId":null}`))
	}))
	defer api.Close()

	client := NewAPIClient(api.URL, nil)
	if _, err := client.Metadata(context.Background(), "test-token", testDocumentID); !errors.Is(err, ErrNotTree) {
		t.Errorf("Metadata error = %v, want ErrNotTree", err)
	}
}

func TestMetadataDescribesOtherStatuses(t *testing.T) {
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "internal error", http.StatusInternalServerError)
	}))
	defer api.Close()

	client := NewAPIClient(api.URL, nil)
	_, err := client.Metadata(context.Background(), "test-token", testDocumentID)
	if err == nil {
		t.Fatal("Metadata error = nil, want an error")
	}
	// The API's verdicts are reserved for 404 and 401/403; a 500 is
	// neither, and must not masquerade as one.
	if errors.Is(err, ErrNotFound) || errors.Is(err, ErrForbidden) || errors.Is(err, ErrNotTree) {
		t.Errorf("Metadata error = %v, want a descriptive error", err)
	}
	if !strings.Contains(err.Error(), "500") {
		t.Errorf("Metadata error = %v, want it to name the status", err)
	}
}

func TestMetadataSendsBearerTokenToTheTreeEndpoint(t *testing.T) {
	var gotMethod, gotPath, gotAuthorization string
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod = r.Method
		gotPath = r.URL.Path
		gotAuthorization = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"` + testDocumentID + `","bucket":"default","key":"t","kind":"tree","contentDocumentId":null}`))
	}))
	defer api.Close()

	// The base URL carries a trailing slash on purpose: the client must
	// join with exactly one slash either way.
	client := NewAPIClient(api.URL+"/", nil)
	if _, err := client.Metadata(context.Background(), "test-token", testDocumentID); err != nil {
		t.Fatalf("Metadata error = %v, want nil", err)
	}

	if gotMethod != http.MethodGet {
		t.Errorf("request method = %q, want GET", gotMethod)
	}
	if want := "/api/documents/" + testDocumentID + "/tree/metadata"; gotPath != want {
		t.Errorf("request path = %q, want %q", gotPath, want)
	}
	if want := "Bearer test-token"; gotAuthorization != want {
		t.Errorf("Authorization = %q, want %q", gotAuthorization, want)
	}
}

func TestMetadataRejectsMalformedDocumentIDBeforeTheRequest(t *testing.T) {
	requests := 0
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests++
		w.WriteHeader(http.StatusOK)
	}))
	defer api.Close()

	client := NewAPIClient(api.URL, nil)
	for name, documentID := range map[string]string{
		"empty":                "",
		"a slug, not a UUID":   "doc-1",
		"wrong version nibble": "123e4567-e89b-62d3-a456-426614174000",
		"wrong variant nibble": "123e4567-e89b-42d3-c456-426614174000",
		"padded with spaces":   " " + testDocumentID + " ",
		"uppercase garbage":    "NOT-A-UUID",
	} {
		t.Run(name, func(t *testing.T) {
			_, err := client.Metadata(context.Background(), "test-token", documentID)
			if err == nil {
				t.Fatal("Metadata error = nil, want an error")
			}
			// The refusal is local, so it must not claim one of the
			// API's verdicts for a request that was never made.
			if errors.Is(err, ErrNotFound) || errors.Is(err, ErrForbidden) || errors.Is(err, ErrNotTree) {
				t.Errorf("Metadata error = %v, want a local validation error, not an API verdict", err)
			}
		})
	}
	if requests != 0 {
		t.Errorf("the API saw %d requests, want 0: a malformed ID is rejected before any request", requests)
	}
}

func TestMetadataRejectsAnOversizedBody(t *testing.T) {
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"` + testDocumentID + `","padding":"` + strings.Repeat("x", maxMetadataBytes) + `"}`))
	}))
	defer api.Close()

	client := NewAPIClient(api.URL, nil)
	if _, err := client.Metadata(context.Background(), "test-token", testDocumentID); err == nil {
		t.Fatal("Metadata error = nil, want an oversized-body error")
	}
}

func TestNewAPIClientDefaultsTheHTTPClient(t *testing.T) {
	client := NewAPIClient("http://localhost:3000", nil)
	if client.httpClient == nil {
		t.Fatal("NewAPIClient left a nil http client")
	}
	if client.httpClient.Timeout != 5*time.Second {
		t.Errorf("default client timeout = %v, want 5s", client.httpClient.Timeout)
	}

	// A caller that passes its own client owns its timeout.
	custom := &http.Client{Timeout: time.Second}
	client = NewAPIClient("http://localhost:3000", custom)
	if client.httpClient != custom {
		t.Error("NewAPIClient replaced the caller's http client")
	}
}

func TestValidDocumentID(t *testing.T) {
	for name, documentID := range map[string]string{
		"version 4 lowercase":  "123e4567-e89b-42d3-a456-426614174000",
		"version 4 uppercase":  "123E4567-E89B-42D3-A456-426614174000",
		"version 1":            "123e4567-e89b-12d3-a456-426614174000",
		"version 5, variant b": "123e4567-e89b-52d3-b456-426614174000",
	} {
		t.Run(name, func(t *testing.T) {
			if !ValidDocumentID(documentID) {
				t.Errorf("ValidDocumentID(%q) = false, want true", documentID)
			}
		})
	}
	for name, documentID := range map[string]string{
		"empty":              "",
		"a slug":             "doc-1",
		"missing groups":     "123e4567e89b42d3a456426614174000",
		"wrong version":      "123e4567-e89b-62d3-a456-426614174000",
		"wrong variant":      "123e4567-e89b-42d3-0456-426614174000",
		"variant outside sf": "123e4567-e89b-42d3-c456-426614174000",
		"padded":             " 123e4567-e89b-42d3-a456-426614174000 ",
	} {
		t.Run(name, func(t *testing.T) {
			if ValidDocumentID(documentID) {
				t.Errorf("ValidDocumentID(%q) = true, want false", documentID)
			}
		})
	}
}
