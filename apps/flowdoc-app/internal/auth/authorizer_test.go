package auth

import (
	"context"
	"strings"
	"testing"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/flowdoc"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/token"
)

// testTreeID is a version-4 UUID the FlowDoc API accepts.
const testTreeID = "123e4567-e89b-42d3-a456-426614174000"

// treeMetadata is the verified projection the API returns for the test
// tree.
func treeMetadata() flowdoc.TreeMetadata {
	return flowdoc.TreeMetadata{
		ID: testTreeID, Bucket: "default", Key: "trees/spec", Kind: "tree",
	}
}

func TestDemoTreeAuthorizerGrantsTheConfiguredTree(t *testing.T) {
	for name, tc := range map[string]struct {
		bucket string
		role   string
	}{
		"owner on the default bucket": {"default", token.RoleOwner},
		"viewer on a team bucket":     {"acme-marketing", token.RoleViewer},
		"editor on a short bucket":    {"abc", token.RoleEditor},
	} {
		t.Run(name, func(t *testing.T) {
			authorizer, err := NewDemoTreeAuthorizer(tc.bucket, tc.role)
			if err != nil {
				t.Fatalf("NewDemoTreeAuthorizer(%q, %q) error = %v, want nil", tc.bucket, tc.role, err)
			}
			metadata := treeMetadata()
			metadata.Bucket = tc.bucket
			grant, err := authorizer.TreeGrant(context.Background(), token.Identity{ID: "u1", Name: "Ada"}, metadata)
			if err != nil {
				t.Fatalf("TreeGrant error = %v, want nil", err)
			}
			want := token.TreeGrant{TreeID: testTreeID, Bucket: tc.bucket, Prefix: "", Role: tc.role}
			if grant != want {
				t.Errorf("grant = %+v, want %+v", grant, want)
			}

			// The demo grants every authenticated user the same access:
			// the identity does not change the grant.
			other, err := authorizer.TreeGrant(context.Background(), token.Identity{ID: "someone-else", Name: "Alan"}, metadata)
			if err != nil {
				t.Fatalf("TreeGrant error = %v, want nil", err)
			}
			if other != grant {
				t.Errorf("grant for a second identity = %+v, want the same %+v", other, grant)
			}
		})
	}
}

func TestDemoTreeAuthorizerRejectsUnusableMetadata(t *testing.T) {
	authorizer, err := NewDemoTreeAuthorizer("default", token.RoleOwner)
	if err != nil {
		t.Fatalf("NewDemoTreeAuthorizer error = %v, want nil", err)
	}
	base := treeMetadata()
	for name, metadata := range map[string]func() flowdoc.TreeMetadata{
		"a non-tree":            func() flowdoc.TreeMetadata { m := base; m.Kind = "document"; return m },
		"missing kind":          func() flowdoc.TreeMetadata { m := base; m.Kind = ""; return m },
		"another bucket":        func() flowdoc.TreeMetadata { m := base; m.Bucket = "acme"; return m },
		"malformed tree id":     func() flowdoc.TreeMetadata { m := base; m.ID = "doc-1"; return m },
		"empty tree id":         func() flowdoc.TreeMetadata { m := base; m.ID = ""; return m },
		"empty key":             func() flowdoc.TreeMetadata { m := base; m.Key = ""; return m },
		"absolute key":          func() flowdoc.TreeMetadata { m := base; m.Key = "/trees/spec"; return m },
	} {
		t.Run(name, func(t *testing.T) {
			grant, err := authorizer.TreeGrant(context.Background(), token.Identity{ID: "u1", Name: "Ada"}, metadata())
			if err == nil {
				t.Error("TreeGrant error = nil, want an error")
			}
			if grant != (token.TreeGrant{}) {
				t.Errorf("TreeGrant returned %+v alongside the error, want the zero grant", grant)
			}
		})
	}
}

func TestNewDemoTreeAuthorizerRejectsInvalidConfiguration(t *testing.T) {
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
			authorizer, err := NewDemoTreeAuthorizer(tc.bucket, tc.role)
			if err == nil {
				t.Errorf("NewDemoTreeAuthorizer(%q, %q) error = nil, want an error", tc.bucket, tc.role)
			}
			if authorizer != nil {
				t.Error("NewDemoTreeAuthorizer returned an authorizer alongside the error")
			}
		})
	}
}

func TestNewDemoTreeAuthorizerAcceptsEveryDocumentRole(t *testing.T) {
	for _, role := range []string{token.RoleViewer, token.RoleCommenter, token.RoleEditor, token.RoleReviewer, token.RoleOwner} {
		authorizer, err := NewDemoTreeAuthorizer("default", role)
		if err != nil {
			t.Errorf("NewDemoTreeAuthorizer(default, %q) error = %v, want nil", role, err)
			continue
		}
		grant, err := authorizer.TreeGrant(context.Background(), token.Identity{ID: "u1", Name: "Ada"}, treeMetadata())
		if err != nil {
			t.Errorf("TreeGrant error = %v, want nil", err)
			continue
		}
		if grant.Role != role {
			t.Errorf("grant role = %q, want %q", grant.Role, role)
		}
	}
}
