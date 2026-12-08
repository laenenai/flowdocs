package auth

import (
	"context"
	"strings"
	"testing"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/token"
)

// testDocumentID is a version-4 UUID the FlowDoc API accepts.
const testDocumentID = "123e4567-e89b-42d3-a456-426614174000"

func TestDemoAuthorizerGrantsTheConfiguredScope(t *testing.T) {
	for name, tc := range map[string]struct {
		bucket string
		role   string
	}{
		"owner on the default bucket": {"default", token.RoleOwner},
		"viewer on a team bucket":     {"acme-marketing", token.RoleViewer},
		"editor on a short bucket":    {"abc", token.RoleEditor},
	} {
		t.Run(name, func(t *testing.T) {
			authorizer, err := NewDemoAuthorizer(tc.bucket, tc.role)
			if err != nil {
				t.Fatalf("NewDemoAuthorizer(%q, %q) error = %v, want nil", tc.bucket, tc.role, err)
			}
			scope, err := authorizer.ScopeFor(context.Background(), token.Identity{ID: "u1", Name: "Ada"}, testDocumentID)
			if err != nil {
				t.Fatalf("ScopeFor error = %v, want nil", err)
			}
			want := token.Scope{Bucket: tc.bucket, Prefix: "", Role: tc.role, DocumentID: testDocumentID}
			if scope != want {
				t.Errorf("scope = %+v, want %+v", scope, want)
			}

			// The demo grants every authenticated user the same access:
			// the identity does not change the scope.
			other, err := authorizer.ScopeFor(context.Background(), token.Identity{ID: "someone-else", Name: "Alan"}, testDocumentID)
			if err != nil {
				t.Fatalf("ScopeFor error = %v, want nil", err)
			}
			if other != scope {
				t.Errorf("scope for a second identity = %+v, want the same %+v", other, scope)
			}
		})
	}
}

func TestDemoAuthorizerRejectsUnusableDocumentID(t *testing.T) {
	authorizer, err := NewDemoAuthorizer("default", token.RoleOwner)
	if err != nil {
		t.Fatalf("NewDemoAuthorizer error = %v, want nil", err)
	}
	for name, documentID := range map[string]string{
		"empty":                "",
		"a slug, not a UUID":   "doc-1",
		"wrong version nibble": "123e4567-e89b-62d3-a456-426614174000",
		"wrong variant nibble": "123e4567-e89b-42d3-c456-426614174000",
		"padded with spaces":   " " + testDocumentID + " ",
	} {
		t.Run(name, func(t *testing.T) {
			scope, err := authorizer.ScopeFor(context.Background(), token.Identity{ID: "u1", Name: "Ada"}, documentID)
			if err == nil {
				t.Error("ScopeFor error = nil, want an error")
			}
			if scope != (token.Scope{}) {
				t.Errorf("ScopeFor returned %+v alongside the error, want the zero scope", scope)
			}
		})
	}
}

func TestNewDemoAuthorizerRejectsInvalidConfiguration(t *testing.T) {
	for name, tc := range map[string]struct{ bucket, role string }{
		"empty bucket":         {"", token.RoleOwner},
		"blank bucket":         {"   ", token.RoleOwner},
		"uppercase in bucket":  {"Default", token.RoleOwner},
		"underscore in bucket": {"acme_bucket", token.RoleOwner},
		"space in bucket":      {"acme marketing", token.RoleOwner},
		"bucket too short":     {"ab", token.RoleOwner},
		"bucket too long":      {strings.Repeat("a", 64), token.RoleOwner},
		"empty role":           {"default", ""},
		"unknown role":         {"default", "root"},
		"role with padding":    {"default", " owner"},
	} {
		t.Run(name, func(t *testing.T) {
			authorizer, err := NewDemoAuthorizer(tc.bucket, tc.role)
			if err == nil {
				t.Errorf("NewDemoAuthorizer(%q, %q) error = nil, want an error", tc.bucket, tc.role)
			}
			if authorizer != nil {
				t.Error("NewDemoAuthorizer returned an authorizer alongside the error")
			}
		})
	}
}

func TestNewDemoAuthorizerAcceptsEveryDocumentRole(t *testing.T) {
	for _, role := range []string{token.RoleViewer, token.RoleCommenter, token.RoleEditor, token.RoleReviewer, token.RoleOwner} {
		authorizer, err := NewDemoAuthorizer("default", role)
		if err != nil {
			t.Errorf("NewDemoAuthorizer(default, %q) error = %v, want nil", role, err)
			continue
		}
		scope, err := authorizer.ScopeFor(context.Background(), token.Identity{ID: "u1", Name: "Ada"}, testDocumentID)
		if err != nil {
			t.Errorf("ScopeFor error = %v, want nil", err)
			continue
		}
		if scope.Role != role {
			t.Errorf("scope role = %q, want %q", scope.Role, role)
		}
	}
}
